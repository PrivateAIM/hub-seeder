/*
 * Copyright (c) 2026.
 * For the full copyright and license information,
 * view the LICENSE file that was distributed with this source code.
 */

import { randomUUID } from 'node:crypto';
import type { Node } from '@privateaim/core-kit';
import type { Logger } from '@privateaim/server-kit';
import { createClientError } from 'hapic';
import {
    beforeEach,
    describe,
    expect,
    it,
} from 'vitest';

import type { NodeSeedAPI } from '../../src/commands/seed-node/node.ts';
import { ensureNode } from '../../src/commands/seed-node/node.ts';
import type { RealmLookupAPI, ResolvedRealm } from '../../src/commands/seed-node/realm.ts';
import { resolveRealm } from '../../src/commands/seed-node/realm.ts';

type QueryInput = { filters?: Record<string, unknown[]> };

function matchesFilters(record: Record<string, any>, query?: QueryInput): boolean {
    const filters = query?.filters ?? {};
    return Object.entries(filters).every(([key, values]) => values.includes(record[key]));
}

type FakeRealmAPI = {
    realms: ResolvedRealm[];
    calls: string[];
    getOne: (id: string) => Promise<{ data: ResolvedRealm, meta: Record<string, never> }>;
    getMany: (query?: QueryInput) => Promise<{ data: ResolvedRealm[], meta: Record<string, never> }>;
};

/**
 * Behaves like Authup's realm endpoints: a record read of an unknown id answers
 * 404 (as the HTTP client's error), a collection read returns the matching rows.
 */
function createFakeRealmAPI(realms: ResolvedRealm[]): FakeRealmAPI {
    const api: FakeRealmAPI = {
        realms,
        calls: [],
        async getOne(id: string) {
            api.calls.push(`getOne:${id}`);
            const realm = api.realms.find((item) => item.id === id);
            if (!realm) {
                throw createClientError({
                    request: { url: `/realms/${id}`, method: 'GET' },
                    response: new Response(null, { status: 404, statusText: 'Not Found' }) as any,
                });
            }
            return { data: realm, meta: {} };
        },
        async getMany(query?: QueryInput) {
            api.calls.push(`getMany:${JSON.stringify(query?.filters ?? {})}`);
            return { data: api.realms.filter((realm) => matchesFilters(realm, query)), meta: {} };
        },
    };
    return api;
}

class FakeNodeAPI {
    readonly created: Partial<Node>[] = [];

    constructor(readonly nodes: Partial<Node>[], readonly actorRealmId: string) {}

    async getMany(query?: QueryInput) {
        return { data: this.nodes.filter((node) => matchesFilters(node, query)), meta: {} };
    }

    async create(data: Partial<Node>) {
        this.created.push(data);
        const node = {
            id: randomUUID(),
            ...data,
            realmId: data.realmId ?? this.actorRealmId,
        };
        this.nodes.push(node);
        return { data: node, meta: {} };
    }
}

const silentLogger = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
} as unknown as Logger;

const masterRealm: ResolvedRealm = { id: randomUUID(), name: 'master' };
const location1: ResolvedRealm = { id: randomUUID(), name: 'location-1' };
const location2: ResolvedRealm = { id: randomUUID(), name: 'location-2' };

describe('resolveRealm', () => {
    let api: FakeRealmAPI;

    beforeEach(() => {
        api = createFakeRealmAPI([masterRealm, location1, location2]);
    });

    it('should resolve a realm name to its id', async () => {
        const realm = await resolveRealm(api as unknown as RealmLookupAPI, 'location-1');
        expect(realm).toEqual(location1);
    });

    it('should accept a realm id as is', async () => {
        const realm = await resolveRealm(api as unknown as RealmLookupAPI, location2.id);
        expect(realm).toEqual(location2);
        expect(api.calls).toEqual([`getOne:${location2.id}`]);
    });

    it('should resolve a uuid-shaped realm name when no realm has that id', async () => {
        const uuidNamed = { id: randomUUID(), name: randomUUID() };
        api.realms.push(uuidNamed);

        const realm = await resolveRealm(api as unknown as RealmLookupAPI, uuidNamed.name);
        expect(realm).toEqual(uuidNamed);
    });

    it('should fail for an unknown realm name', async () => {
        await expect(resolveRealm(api as unknown as RealmLookupAPI, 'location-3'))
            .rejects.toThrow('Authup realm "location-3" was not found');
    });

    it('should fail for an unknown realm id', async () => {
        const unknownId = randomUUID();
        await expect(resolveRealm(api as unknown as RealmLookupAPI, unknownId))
            .rejects.toThrow(`Authup realm "${unknownId}" was not found`);
    });
});

describe('ensureNode', () => {
    const input = {
        name: 'default-1',
        externalName: 'node_default-1',
        type: 'default' as Node['type'],
    };

    it('should create the node in the requested realm', async () => {
        const api = new FakeNodeAPI([], masterRealm.id);

        const node = await ensureNode(api as unknown as NodeSeedAPI, { ...input, realm: location1 }, silentLogger);

        expect(api.created).toEqual([{ ...input, realmId: location1.id }]);
        expect(node.realmId).toBe(location1.id);
    });

    it('should reuse a node that already exists in the requested realm', async () => {
        const existing = {
            id: randomUUID(),
            name: 'default-1',
            realmId: location1.id,
        };
        const api = new FakeNodeAPI([existing], masterRealm.id);

        const node = await ensureNode(api as unknown as NodeSeedAPI, { ...input, realm: location1 }, silentLogger);

        expect(node).toBe(existing);
        expect(api.created).toEqual([]);
    });

    it('should pick the node of the requested realm when the name exists in several realms', async () => {
        const other = {
            id: randomUUID(),
            name: 'default-1',
            realmId: location2.id,
        };
        const wanted = {
            id: randomUUID(),
            name: 'default-1',
            realmId: location1.id,
        };
        const api = new FakeNodeAPI([other, wanted], masterRealm.id);

        const node = await ensureNode(api as unknown as NodeSeedAPI, { ...input, realm: location1 }, silentLogger);

        expect(node).toBe(wanted);
        expect(api.created).toEqual([]);
    });

    it('should fail when the node exists only in another realm', async () => {
        const other = {
            id: randomUUID(),
            name: 'default-1',
            realmId: masterRealm.id,
        };
        const api = new FakeNodeAPI([other], masterRealm.id);

        await expect(ensureNode(api as unknown as NodeSeedAPI, { ...input, realm: location1 }, silentLogger))
            .rejects.toThrow(/already exists in another realm .*delete the node first/);
        expect(api.created).toEqual([]);
        expect(api.nodes).toEqual([other]);
    });

    it('should create the node without a realm when none is requested', async () => {
        const api = new FakeNodeAPI([], masterRealm.id);

        const node = await ensureNode(api as unknown as NodeSeedAPI, input, silentLogger);

        expect(api.created).toEqual([input]);
        expect(api.created[0]).not.toHaveProperty('realmId');
        expect(node.realmId).toBe(masterRealm.id);
    });

    it('should reuse a node of any realm when none is requested', async () => {
        const existing = {
            id: randomUUID(),
            name: 'default-1',
            realmId: location2.id,
        };
        const api = new FakeNodeAPI([existing], masterRealm.id);

        const node = await ensureNode(api as unknown as NodeSeedAPI, input, silentLogger);

        expect(node).toBe(existing);
        expect(api.created).toEqual([]);
    });
});
