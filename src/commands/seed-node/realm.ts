/*
 * Copyright (c) 2026.
 * For the full copyright and license information,
 * view the LICENSE file that was distributed with this source code.
 */

import type { Client as AuthupHttpClient } from '@authup/core-http-kit';
import { isClientError } from '@authup/core-http-kit';

export type RealmLookupAPI = Pick<AuthupHttpClient['realm'], 'getMany' | 'getOne'>;

export interface ResolvedRealm {
    id: string;
    name: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isNotFoundError(error: unknown): boolean {
    return isClientError(error) && (error.status ?? error.response?.status) === 404;
}

/**
 * Resolve an Authup realm given by id or by name.
 *
 * A uuid-shaped value is looked up as an id first; when no realm has that id it
 * is still tried as a name, since a realm name may look like a uuid. Anything
 * else is looked up by name.
 */
export async function resolveRealm(api: RealmLookupAPI, idOrName: string): Promise<ResolvedRealm> {
    const value = idOrName.trim();
    if (!value) {
        throw new Error('Realm id or name must not be empty.');
    }

    if (UUID_PATTERN.test(value)) {
        try {
            const { data: realm } = await api.getOne(value);
            return { id: realm.id, name: realm.name };
        } catch (error) {
            if (!isNotFoundError(error)) throw error;
        }
    }

    const { data: realms } = await api.getMany({ filters: { name: [value] } });
    const realm = realms.find((item) => item.name === value);
    if (realm) {
        return { id: realm.id, name: realm.name };
    }

    throw new Error(`Authup realm "${value}" was not found (looked up by id and name).`);
}
