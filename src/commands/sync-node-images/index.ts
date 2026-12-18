/*
 * Copyright (c) 2026.
 * For the full copyright and license information,
 * view the LICENSE file that was distributed with this source code.
 */

import { type Logger, createLogger } from '@privateaim/server-kit';
import { Harbor } from './harbor.ts';
import {
    buildPolicyName,
    buildTagFilter,
    compareVersions,
    isReleaseVersion,
    parseImageReference,
    parseImagesAnnotation,
} from './images.ts';
import { OCIRegistry } from './registry.ts';

/**
 * Marks the replication policies this command owns; others are never changed or deleted.
 */
export const NODE_IMAGE_SYNC_MARKER = 'Managed by hub-seeder sync-node-images';

/**
 * Harbor project the Node chart's values_harbor.yaml pulls from.
 */
export const NODE_IMAGES_PROJECT = 'node-images';

const CHART_REGISTRY = 'ghcr.io';
const CHART_REPOSITORY = 'privateaim/charts/flame-node';
const IMAGES_ANNOTATION = 'artifacthub.io/images';

/**
 * Harbor cron (6 fields, seconds first): Harbor re-runs every policy daily at 03:30, which also
 * retries failed replications.
 */
export const REPLICATION_SCHEDULE = '0 30 3 * * *';

/**
 * Harbor registry endpoint per upstream registry; other registries get a generic one.
 * An existing endpoint of that name is used as it is, so credentials can be added in Harbor.
 */
const REGISTRY_ENDPOINTS: Record<string, {
    name: string, 
    type: string, 
    url: string 
}> = {
    'docker.io': {
        name: 'docker-hub', 
        type: 'docker-hub', 
        url: 'https://hub.docker.com', 
    },
    'ghcr.io': {
        name: 'ghcr', 
        type: 'github-ghcr', 
        url: 'https://ghcr.io', 
    },
};

export interface SyncNodeImagesCommandOptions {
    /**
     * Harbor base URL, e.g. https://harbor.example.org
     */
    harborURL: string;
    /**
     * Harbor account that may manage projects, registry endpoints and replication (system admin).
     */
    harborUsername: string;
    harborPassword: string;
    /**
     * Oldest chart version (x.y.z) to mirror; empty: all.
     */
    minVersion?: string;
    /**
     * Only log what would change.
     */
    dryRun?: boolean;
    /**
     * Registry API base URL of the Node chart (default https://ghcr.io; tests).
     */
    chartRegistryURL?: string;
    log?: Logger;
}

export interface SyncNodeImagesResult {
    /**
     * "<registry>/<repository>" -> sorted tags to mirror
     */
    repositories: Record<string, string[]>;
    errors: string[];
}

interface ReplicationPolicy {
    id?: number;
    name: string;
    description?: string;
    src_registry?: { id?: number } | null;
    dest_namespace?: string;
    dest_namespace_replace_count?: number;
    filters?: {
        type?: string, 
        value?: unknown, 
        decoration?: string 
    }[] | null;
    trigger?: { type?: string, trigger_settings?: { cron?: string } | null } | null;
    override?: boolean;
    enabled?: boolean;
    replicate_deletion?: boolean;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * "<registry>/<repository>" -> tags, for every released chart version >= minVersion, plus the
 * chart itself. Empty while no chart version carries an image list.
 */
async function readWantedRepositories(
    registry: OCIRegistry,
    minVersion: string,
    errors: string[],
    log: Logger,
): Promise<Map<string, Set<string>>> {
    const versions = (await registry.listTags(CHART_REPOSITORY))
        .filter(isReleaseVersion)
        .filter((version) => !minVersion || compareVersions(version, minVersion) >= 0)
        .sort(compareVersions);
    log.info(`${CHART_REGISTRY}/${CHART_REPOSITORY}: ${versions.length} released versions${minVersion ? ` >= ${minVersion}` : ''}`);

    const wanted = new Map<string, Set<string>>();
    const add = (key: string, tag: string) => {
        wanted.set(key, (wanted.get(key) ?? new Set()).add(tag));
    };

    for (const version of versions) {
        let text: string | undefined;
        try {
            text = (await registry.getChartAnnotations(CHART_REPOSITORY, version))[IMAGES_ANNOTATION];
        } catch (error) {
            errors.push(`${CHART_REPOSITORY}:${version}: ${errorMessage(error)}`);
            continue;
        }
        if (!text) {
            log.info(`  ${version}: no ${IMAGES_ANNOTATION} annotation (released before image lists), skipped`);
            continue;
        }
        for (const reference of parseImagesAnnotation(text)) {
            try {
                const image = parseImageReference(reference);
                add(`${image.registry}/${image.repository}`, image.tag);
            } catch (error) {
                log.info(`  ${version}: skipped ${errorMessage(error)}`);
            }
        }
    }

    // Without any image list there is nothing to mirror, and pruning would delete every policy.
    if (wanted.size > 0) {
        versions.forEach((version) => add(`${CHART_REGISTRY}/${CHART_REPOSITORY}`, version));
    }
    return new Map(wanted.entries().toArray().sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * The fields that decide whether a policy has to be updated.
 */
function comparablePolicy(policy: ReplicationPolicy): string {
    const filters = (policy.filters ?? [])
        .map((filter) => JSON.stringify([filter.type, filter.value, filter.decoration || 'matches']))
        .sort();
    return JSON.stringify([
        policy.src_registry?.id ?? null,
        policy.dest_namespace,
        policy.dest_namespace_replace_count,
        filters,
        !!policy.override,
        !!policy.enabled,
        policy.trigger?.type,
        policy.trigger?.trigger_settings?.cron || '',
        policy.description,
    ]);
}

async function ensureProject(harbor: Harbor, log: Logger) {
    const { status } = await harbor.call('HEAD', `/projects?project_name=${NODE_IMAGES_PROJECT}`, undefined, [200, 404]);
    if (status === 200) {
        return;
    }
    log.info(`Creating public project ${NODE_IMAGES_PROJECT}`);
    await harbor.call('POST', '/projects', { project_name: NODE_IMAGES_PROJECT, metadata: { public: 'true' } });
}

async function ensureRegistryEndpoints(harbor: Harbor, hosts: string[], log: Logger): Promise<Record<string, number | undefined>> {
    const existing = await harbor.paged<{ id: number, name: string }>('/registries');
    const ids: Record<string, number | undefined> = {};
    for (const host of hosts) {
        const spec = REGISTRY_ENDPOINTS[host] ?? {
            name: host.toLowerCase().replace(/[^a-z0-9-]+/g, '-'),
            type: 'docker-registry',
            url: `https://${host}`,
        };
        const found = existing.find((endpoint) => endpoint.name === spec.name);
        if (found) {
            ids[host] = found.id;
            continue;
        }
        log.info(`Creating registry endpoint ${spec.name} (${spec.type}, ${spec.url})`);
        ids[host] = (await harbor.call('POST', '/registries', { ...spec, insecure: false })).id;
    }
    return ids;
}

async function syncPolicies(
    harbor: Harbor,
    wanted: Map<string, Set<string>>,
    registryIds: Record<string, number | undefined>,
    log: Logger,
): Promise<string[]> {
    const existing = new Map<string, ReplicationPolicy>();
    for (const policy of await harbor.paged<ReplicationPolicy>('/replication/policies')) {
        existing.set(policy.name, policy);
    }
    const isManaged = (policy: ReplicationPolicy) => (policy.description ?? '').includes(NODE_IMAGE_SYNC_MARKER);

    const errors: string[] = [];
    const desired = new Set<string>();
    for (const [key, tags] of wanted) {
        const registry = key.slice(0, key.indexOf('/'));
        const repository = key.slice(key.indexOf('/') + 1);
        const name = buildPolicyName(NODE_IMAGES_PROJECT, registry, repository);
        const filter = buildTagFilter(tags);
        desired.add(name);

        const body: ReplicationPolicy = {
            name,
            description: `${NODE_IMAGE_SYNC_MARKER}: ${key} for the FLAME Node charts. Changes are overwritten.`,
            src_registry: { id: registryIds[registry] },
            dest_namespace: NODE_IMAGES_PROJECT,
            dest_namespace_replace_count: 0,
            filters: [
                { type: 'name', value: repository },
                {
                    type: 'tag', 
                    value: filter, 
                    decoration: 'matches', 
                },
            ],
            trigger: { type: 'scheduled', trigger_settings: { cron: REPLICATION_SCHEDULE } },
            override: true,
            enabled: true,
            replicate_deletion: false,
        };

        try {
            const current = existing.get(name);
            let id: number | undefined;
            if (!current) {
                log.info(`Creating policy ${name}: ${repository} tags ${filter}`);
                id = (await harbor.call('POST', '/replication/policies', body)).id;
            } else if (comparablePolicy(current) === comparablePolicy(body)) {
                // Unchanged: left to Harbor's schedule, which also retries failed runs.
                continue;
            } else if (!isManaged(current)) {
                errors.push(`policy ${name} exists but is not managed by hub-seeder; left alone`);
                continue;
            } else {
                log.info(`Updating policy ${name}: ${repository} tags ${filter}`);
                await harbor.call('PUT', `/replication/policies/${current.id}`, { ...body, id: current.id });
                id = current.id;
            }
            log.info(`Starting replication ${name}`);
            await harbor.call('POST', '/replication/executions', { policy_id: id });
        } catch (error) {
            errors.push(errorMessage(error));
        }
    }

    for (const [name, policy] of existing) {
        if (!isManaged(policy) || policy.dest_namespace !== NODE_IMAGES_PROJECT || desired.has(name)) {
            continue;
        }
        try {
            log.info(`Deleting policy ${name}: no released chart needs it`);
            await harbor.call('DELETE', `/replication/policies/${policy.id}`);
        } catch (error) {
            errors.push(errorMessage(error));
        }
    }

    return errors;
}

/**
 * Mirrors the images of the released FLAME Node charts into the Harbor project node-images.
 *
 * Every released ghcr.io/privateaim/charts/flame-node version (x.y.z, >= minVersion) lists the
 * images it can start in its artifacthub.io/images annotation; versions released before that
 * annotation existed are skipped. The command keeps one Harbor pull replication policy per
 * upstream repository, filtered to exactly the tags in use, keeping the upstream path below the
 * project: ghcr.io/privateaim/node-ui -> node-images/privateaim/node-ui, busybox ->
 * node-images/library/busybox. That is the layout the Node chart's values_harbor.yaml pulls from.
 * The chart itself is mirrored the same way.
 *
 * Each run creates the project and the registry endpoints when missing, creates or updates its
 * policies and starts them, and deletes its policies that no chart needs any more. Unchanged
 * policies are re-run by Harbor on their schedule. Images in Harbor are never deleted.
 */
export async function syncNodeImagesCommand(options: SyncNodeImagesCommandOptions): Promise<SyncNodeImagesResult> {
    const log = options.log ?? createLogger();
    const minVersion = (options.minVersion ?? '').trim();
    if (minVersion && !isReleaseVersion(minVersion)) {
        throw new Error(`Minimum chart version "${minVersion}" is not x.y.z.`);
    }

    const result: SyncNodeImagesResult = { repositories: {}, errors: [] };
    const registry = new OCIRegistry(options.chartRegistryURL ?? `https://${CHART_REGISTRY}`);
    const harbor = new Harbor(options.harborURL, options.harborUsername, options.harborPassword, !!options.dryRun, log);

    try {
        const wanted = await readWantedRepositories(registry, minVersion, result.errors, log);
        for (const [key, tags] of wanted) {
            result.repositories[key] = [...tags].sort();
            log.info(`  ${key}: ${buildTagFilter(tags)}`);
        }
        if (wanted.size === 0) {
            log.info('No released chart version carries an image list yet; nothing to sync.');
        } else {
            await ensureProject(harbor, log);
            const hosts = [...new Set(wanted.keys().toArray().map((key) => key.slice(0, key.indexOf('/'))))];
            const registryIds = await ensureRegistryEndpoints(harbor, hosts, log);
            result.errors.push(...await syncPolicies(harbor, wanted, registryIds, log));
        }
    } catch (error) {
        // Chart registry or Harbor unreachable, project or endpoints not creatable.
        result.errors.push(errorMessage(error));
    }

    result.errors.forEach((error) => log.error(error));
    log.info(`Done: ${Object.keys(result.repositories).length} repositories, ${result.errors.length} errors`);
    return result;
}
