/*
 * Copyright (c) 2026.
 * For the full copyright and license information,
 * view the LICENSE file that was distributed with this source code.
 */

/* eslint-disable max-classes-per-file */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
} from 'vitest';

import {
    NODE_IMAGE_SYNC_MARKER,
    REPLICATION_SCHEDULE,
    type SyncNodeImagesCommandOptions,
    syncNodeImagesCommand,
} from '../../src/commands/sync-node-images/index.ts';
import {
    buildPolicyName,
    buildTagFilter,
    compareVersions,
    parseImageReference,
    parseImagesAnnotation,
} from '../../src/commands/sync-node-images/images.ts';

// ---------------------------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------------------------

interface Server {
    url: string;
    close: () => Promise<void>;
}

async function listen(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void): Promise<Server> {
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => { chunks.push(chunk); });
        req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res));
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const { port } = server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((resolve) => { server.close(() => resolve()); }),
    };
}

function sendJSON(res: http.ServerResponse, status: number, data?: unknown, headers: Record<string, string> = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(data === undefined ? '' : JSON.stringify(data));
}

function imagesAnnotation(images: string[]): string {
    return images.map((image) => `- name: ${image.split('/').pop()?.split(':')[0]}\n  image: ${image}\n`).join('');
}

/**
 * OCI registry holding flame-node chart versions. Requires a bearer token (anonymous token
 * flow), pages the tag list two at a time and redirects blob downloads, like ghcr.io.
 */
class FakeChartRegistry {
    charts = new Map<string, Record<string, string>>();

    extraTags: string[] = [];

    server!: Server;

    async start() {
        this.server = await listen((req, _body, res) => this.handle(req, res));
        return this;
    }

    handle(req: http.IncomingMessage, res: http.ServerResponse) {
        const url = new URL(req.url as string, this.server.url);
        if (url.pathname === '/token') {
            sendJSON(res, 200, { token: `anon:${url.searchParams.get('scope')}` });
            return;
        }
        if (url.pathname.startsWith('/storage/')) {
            if (req.headers.authorization) {
                sendJSON(res, 400, { error: 'storage rejects registry tokens' });
                return;
            }
            const version = url.pathname.split('/').pop() as string;
            sendJSON(res, 200, {
                name: 'flame-node', 
                version, 
                annotations: this.charts.get(version), 
            });
            return;
        }
        if (req.headers.authorization !== 'Bearer anon:repository:privateaim/charts/flame-node:pull') {
            res.writeHead(401, { 'WWW-Authenticate': `Bearer realm="${this.server.url}/token",service="fake",scope="repository:privateaim/charts/flame-node:pull"` });
            res.end();
            return;
        }

        const prefix = '/v2/privateaim/charts/flame-node/';
        if (url.pathname === `${prefix}tags/list`) {
            const all = [...this.charts.keys(), ...this.extraTags];
            const last = url.searchParams.get('last');
            const start = last ? all.indexOf(last) + 1 : 0;
            const page = all.slice(start, start + 2);
            const headers: Record<string, string> = {};
            if (start + 2 < all.length) {
                headers.Link = `</v2/privateaim/charts/flame-node/tags/list?n=2&last=${page[page.length - 1]}>; rel="next"`;
            }
            sendJSON(res, 200, { name: 'privateaim/charts/flame-node', tags: page }, headers);
            return;
        }
        if (url.pathname.startsWith(`${prefix}manifests/`)) {
            const version = url.pathname.split('/').pop() as string;
            sendJSON(res, 200, {
                schemaVersion: 2,
                config: { mediaType: 'application/vnd.cncf.helm.config.v1+json', digest: `sha256:${version}` },
            });
            return;
        }
        if (url.pathname.startsWith(`${prefix}blobs/`)) {
            const version = url.pathname.split(':').pop() as string;
            res.writeHead(307, { Location: `/storage/${version}` });
            res.end();
            return;
        }
        sendJSON(res, 404, { errors: [{ code: 'NAME_UNKNOWN' }] });
    }
}

interface FakePolicy {
    id: number;
    name: string;
    description?: string;
    src_registry?: { id?: number };
    dest_namespace?: string;
    dest_namespace_replace_count?: number;
    filters?: {
        type: string, 
        value: string, 
        decoration?: string 
    }[];
    trigger?: { type: string, trigger_settings?: { cron?: string } };
    override?: boolean;
    enabled?: boolean;
}

/**
 * In-memory Harbor v2.0 API: projects, registry endpoints, replication policies and executions.
 */
class FakeHarbor {
    projects = new Map<string, { public: string }>();

    registries: {
        id: number, 
        name: string, 
        type: string, 
        url: string, 
        credential?: unknown 
    }[] = [];

    policies: FakePolicy[] = [];

    executions: { policy_id: number, status: string }[] = [];

    writes: string[] = [];

    nextId = 1;

    server!: Server;

    async start() {
        this.server = await listen((req, body, res) => this.handle(req, body, res));
        return this;
    }

    get url() {
        return this.server.url;
    }

    paged<T>(items: T[], url: URL): T[] {
        const page = Number(url.searchParams.get('page') || 1);
        const size = Number(url.searchParams.get('page_size') || 10);
        return items.slice((page - 1) * size, page * size);
    }

    handle(req: http.IncomingMessage, body: string, res: http.ServerResponse) {
        if (req.headers.authorization !== `Basic ${Buffer.from('admin:secret').toString('base64')}`) {
            sendJSON(res, 401, { errors: [{ code: 'UNAUTHORIZED' }] });
            return;
        }
        const url = new URL(req.url as string, this.server.url);
        const path = url.pathname.replace(/^\/api\/v2\.0/, '');
        const method = req.method as string;
        const data = body ? JSON.parse(body) : undefined;
        if (method !== 'GET' && method !== 'HEAD') {
            this.writes.push(`${method} ${path}`);
        }

        if (path === '/projects' && method === 'HEAD') {
            res.writeHead(this.projects.has(url.searchParams.get('project_name') as string) ? 200 : 404);
            res.end();
            return;
        }
        if (path === '/projects' && method === 'POST') {
            this.projects.set(data.project_name, { public: data.metadata.public });
            sendJSON(res, 201, undefined, { Location: `/api/v2.0/projects/${this.nextId++}` });
            return;
        }
        if (path === '/registries' && method === 'GET') {
            sendJSON(res, 200, this.paged(this.registries, url));
            return;
        }
        if (path === '/registries' && method === 'POST') {
            const id = this.nextId++;
            this.registries.push({ id, ...data });
            sendJSON(res, 201, undefined, { Location: `/api/v2.0/registries/${id}` });
            return;
        }
        if (path === '/replication/policies' && method === 'GET') {
            sendJSON(res, 200, this.paged(this.policies, url));
            return;
        }
        if (path === '/replication/policies' && method === 'POST') {
            const id = this.nextId++;
            this.policies.push({ ...data, id });
            sendJSON(res, 201, undefined, { Location: `/api/v2.0/replication/policies/${id}` });
            return;
        }
        const policyMatch = /^\/replication\/policies\/(\d+)$/.exec(path);
        if (policyMatch) {
            const id = Number(policyMatch[1]);
            const index = this.policies.findIndex((policy) => policy.id === id);
            if (index < 0) {
                sendJSON(res, 404, {});
                return;
            }
            if (method === 'PUT') {
                this.policies[index] = { ...data, id };
            } else if (method === 'DELETE') {
                this.policies.splice(index, 1);
            }
            sendJSON(res, 200);
            return;
        }
        if (path === '/replication/executions' && method === 'POST') {
            this.executions.push({ policy_id: data.policy_id, status: 'InProgress' });
            sendJSON(res, 201, undefined, { Location: `/api/v2.0/replication/executions/${this.nextId++}` });
            return;
        }
        sendJSON(res, 404, { errors: [{ code: 'NOT_FOUND', message: `${method} ${path}` }] });
    }

    finishRuns(status = 'Succeed') {
        this.executions.forEach((execution) => { execution.status = status; });
    }

    policy(repository: string): FakePolicy | undefined {
        return this.policies.find((policy) => policy.filters?.some((f) => f.type === 'name' && f.value === repository));
    }

    tagFilter(repository: string): string | undefined {
        return this.policy(repository)?.filters?.find((f) => f.type === 'tag')?.value;
    }
}

function createLog() {
    const lines: string[] = [];
    const record = (message: string) => { lines.push(message); };
    return {
        lines,
        log: {
            info: record, 
            warn: record, 
            error: record, 
            debug: record,
        } as any,
    };
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

describe('image references', () => {
    it('should resolve registry, repository and tag like container runtimes do', () => {
        expect(parseImageReference('busybox:1.37')).toEqual({
            registry: 'docker.io', 
            repository: 'library/busybox', 
            tag: '1.37', 
        });
        expect(parseImageReference('bitnami/redis:8.0')).toEqual({
            registry: 'docker.io', 
            repository: 'bitnami/redis', 
            tag: '8.0', 
        });
        expect(parseImageReference('docker.io/library/postgres:17.6')).toEqual({
            registry: 'docker.io', 
            repository: 'library/postgres', 
            tag: '17.6', 
        });
        expect(parseImageReference('registry-1.docker.io/nginx:1.29')).toEqual({
            registry: 'docker.io', 
            repository: 'library/nginx', 
            tag: '1.29', 
        });
        expect(parseImageReference('ghcr.io/privateaim/node-ui:0.9.1')).toEqual({
            registry: 'ghcr.io', 
            repository: 'privateaim/node-ui', 
            tag: '0.9.1', 
        });
        expect(parseImageReference('localhost:5000/team/app:1.0@sha256:abc')).toEqual({
            registry: 'localhost:5000', 
            repository: 'team/app', 
            tag: '1.0', 
        });
    });

    it('should reject references without a pinned tag', () => {
        expect(() => parseImageReference('busybox')).toThrow(/no pinned tag/);
        expect(() => parseImageReference('busybox:latest')).toThrow(/no pinned tag/);
        expect(() => parseImageReference('busybox@sha256:abc')).toThrow(/no pinned tag/);
        expect(() => parseImageReference('localhost:5000/app')).toThrow(/no pinned tag/);
    });

    it('should read the image values of the artifacthub.io/images annotation', () => {
        const text = '- name: ui\n  image: ghcr.io/privateaim/node-ui:0.9.1\n- name: busybox\n  image: "busybox:1.37"\n- image: \'nginx:1.29\'\n';
        expect(parseImagesAnnotation(text)).toEqual(['ghcr.io/privateaim/node-ui:0.9.1', 'busybox:1.37', 'nginx:1.29']);
    });

    it('should build tag filters, policy names and version order', () => {
        expect(buildTagFilter(['1.38', '1.37'])).toBe('{1.37,1.38}');
        expect(buildTagFilter(['1.37'])).toBe('1.37');
        expect(buildPolicyName('node-images', 'ghcr.io', 'PrivateAIM/node_ui')).toBe('node-images-ghcr.io-privateaim-node-ui');
        expect(['1.10.0', '1.2.0', '1.9.3'].sort(compareVersions)).toEqual(['1.2.0', '1.9.3', '1.10.0']);
        expect(() => compareVersions('1.0', '1.0.0')).toThrow();
    });
});

describe('syncNodeImagesCommand', () => {
    let registry: FakeChartRegistry;
    let harbor: FakeHarbor;

    beforeEach(async () => {
        registry = await new FakeChartRegistry().start();
        harbor = await new FakeHarbor().start();
        // Released before image lists existed.
        registry.charts.set('1.6.0', {});
        registry.charts.set('1.7.0', {
            'artifacthub.io/images': imagesAnnotation([
                'ghcr.io/privateaim/node-ui:0.9.0',
                'busybox:1.37',
                'chrislusf/seaweedfs:4.37',
            ]),
        });
        registry.charts.set('1.8.0', {
            'artifacthub.io/images': imagesAnnotation([
                'ghcr.io/privateaim/node-ui:0.9.1',
                'busybox:1.38',
                'chrislusf/seaweedfs:4.39',
                'ghcr.io/privateaim/latest-only:latest',
            ]),
        });
        // Not released versions: never mirrored.
        registry.extraTags = ['1.9.0-rc.1', 'sha-abc123'];
    });

    afterEach(async () => {
        await registry.server.close();
        await harbor.server.close();
    });

    function options(overrides: Partial<SyncNodeImagesCommandOptions> = {}): SyncNodeImagesCommandOptions {
        return {
            harborURL: harbor.url,
            harborUsername: 'admin',
            harborPassword: 'secret',
            chartRegistryURL: registry.server.url,
            log: createLog().log,
            ...overrides,
        };
    }

    it('should create the project, endpoints and one exact-tag policy per repository, then start them', async () => {
        const result = await syncNodeImagesCommand(options());

        expect(result.errors).toEqual([]);
        expect(result.repositories).toEqual({
            'docker.io/chrislusf/seaweedfs': ['4.37', '4.39'],
            'docker.io/library/busybox': ['1.37', '1.38'],
            'ghcr.io/privateaim/charts/flame-node': ['1.6.0', '1.7.0', '1.8.0'],
            'ghcr.io/privateaim/node-ui': ['0.9.0', '0.9.1'],
        });

        expect(harbor.projects.get('node-images')).toEqual({ public: 'true' });
        expect(harbor.registries.map((r) => [r.name, r.type, r.url])).toEqual([
            ['docker-hub', 'docker-hub', 'https://hub.docker.com'],
            ['ghcr', 'github-ghcr', 'https://ghcr.io'],
        ]);

        expect(harbor.policies).toHaveLength(4);
        const busybox = harbor.policy('library/busybox') as FakePolicy;
        expect(busybox.name).toBe('node-images-docker.io-library-busybox');
        expect(busybox.description).toContain(NODE_IMAGE_SYNC_MARKER);
        expect(busybox.src_registry?.id).toBe(harbor.registries[0]?.id);
        expect(busybox.dest_namespace).toBe('node-images');
        expect(busybox.dest_namespace_replace_count).toBe(0);
        expect(busybox.trigger).toEqual({ type: 'scheduled', trigger_settings: { cron: REPLICATION_SCHEDULE } });
        expect(harbor.tagFilter('library/busybox')).toBe('{1.37,1.38}');
        expect(harbor.policy('privateaim/node-ui')?.src_registry?.id).toBe(harbor.registries[1]?.id);
        expect(harbor.tagFilter('privateaim/charts/flame-node')).toBe('{1.6.0,1.7.0,1.8.0}');

        expect(harbor.executions.map((e) => e.policy_id).sort()).toEqual(harbor.policies.map((p) => p.id).sort());
    });

    it('should change nothing on a rerun once the replications succeeded', async () => {
        await syncNodeImagesCommand(options());
        harbor.finishRuns('Succeed');
        harbor.writes = [];

        const result = await syncNodeImagesCommand(options());

        expect(result.errors).toEqual([]);
        expect(harbor.writes).toEqual([]);
    });

    it('should leave unchanged policies to Harbor\'s schedule, also after a failed or running replication', async () => {
        await syncNodeImagesCommand(options());
        const busybox = harbor.policy('library/busybox') as FakePolicy;
        harbor.executions.push({ policy_id: busybox.id, status: 'Failed' });
        harbor.writes = [];

        await syncNodeImagesCommand(options());

        expect(harbor.writes).toEqual([]);
    });

    it('should narrow the policies to minVersion and delete the ones no chart needs', async () => {
        registry.charts.set('1.7.0', { 'artifacthub.io/images': imagesAnnotation(['busybox:1.37', 'ghcr.io/privateaim/old-component:1.0.0']) });
        await syncNodeImagesCommand(options());
        harbor.finishRuns('Succeed');
        expect(harbor.policy('privateaim/old-component')).toBeDefined();

        const result = await syncNodeImagesCommand(options({ minVersion: '1.8.0' }));

        expect(result.errors).toEqual([]);
        expect(harbor.policy('privateaim/old-component')).toBeUndefined();
        expect(harbor.tagFilter('library/busybox')).toBe('1.38');
        expect(harbor.tagFilter('privateaim/charts/flame-node')).toBe('1.8.0');
        expect(harbor.policy('library/busybox')?.id).toBeDefined();
    });

    it('should leave policies alone that it does not manage', async () => {
        harbor.policies.push({
            id: 900,
            name: 'node-images-docker.io-library-busybox',
            description: 'hand-made',
            dest_namespace: 'node-images',
            filters: [{ type: 'name', value: 'library/busybox' }],
        });
        harbor.policies.push({
            id: 901, 
            name: 'unrelated', 
            description: 'hand-made', 
            dest_namespace: 'node-images',
        });

        const result = await syncNodeImagesCommand(options());

        expect(result.errors).toEqual([
            'policy node-images-docker.io-library-busybox exists but is not managed by hub-seeder; left alone',
        ]);
        expect(harbor.policies.find((p) => p.id === 900)?.description).toBe('hand-made');
        expect(harbor.policies.find((p) => p.id === 901)).toBeDefined();
    });

    it('should create a generic endpoint for other registries', async () => {
        registry.charts.set('1.8.0', { 'artifacthub.io/images': imagesAnnotation(['quay.io/keycloak/keycloak:26.0']) });

        await syncNodeImagesCommand(options());

        expect(harbor.registries.find((r) => r.name === 'quay-io')).toMatchObject({ type: 'docker-registry', url: 'https://quay.io' });
    });

    it('should only log in dry-run mode', async () => {
        const { log, lines } = createLog();

        const result = await syncNodeImagesCommand(options({ dryRun: true, log }));

        expect(result.errors).toEqual([]);
        expect(harbor.writes).toEqual([]);
        expect(lines.some((line) => line.includes('[dry-run] POST /replication/policies'))).toBe(true);
    });

    it('should change nothing while no chart carries an image list', async () => {
        await syncNodeImagesCommand(options());
        harbor.finishRuns('Succeed');
        harbor.writes = [];
        for (const version of ['1.7.0', '1.8.0']) {
            registry.charts.set(version, {});
        }

        const result = await syncNodeImagesCommand(options());

        expect(result.errors).toEqual([]);
        expect(result.repositories).toEqual({});
        expect(harbor.writes).toEqual([]);
    });

    it('should page through more than 100 existing policies', async () => {
        for (let i = 0; i < 150; i++) {
            harbor.policies.push({
                id: 1000 + i, 
                name: `other-${i}`, 
                description: 'hand-made', 
            });
        }

        await syncNodeImagesCommand(options());
        harbor.finishRuns('Succeed');
        harbor.writes = [];
        await syncNodeImagesCommand(options());

        expect(harbor.policies).toHaveLength(154);
        expect(harbor.writes).toEqual([]);
    });

    it('should report a Harbor that rejects the credentials', async () => {
        const result = await syncNodeImagesCommand(options({ harborPassword: 'wrong' }));

        expect(result.errors).toHaveLength(1);
        expect(result.errors[0]).toMatch(/HTTP 401/);
    });

    it('should report a chart repository that cannot be read', async () => {
        const result = await syncNodeImagesCommand(options({ chartRegistryURL: `${registry.server.url}/missing` }));

        expect(result.errors).toHaveLength(1);
        expect(result.errors[0]).toMatch(/HTTP 404/);
        expect(harbor.writes).toEqual([]);
    });

    it('should reject an invalid minimum version', async () => {
        await expect(syncNodeImagesCommand(options({ minVersion: '1.8' }))).rejects.toThrow(/not x.y.z/);
    });
});
