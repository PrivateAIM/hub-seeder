/*
 * Copyright (c) 2026.
 * For the full copyright and license information,
 * view the LICENSE file that was distributed with this source code.
 */

import type { Client } from '@privateaim/core-http-kit';
import type { Node } from '@privateaim/core-kit';
import type { Logger } from '@privateaim/server-kit';

import type { ResolvedRealm } from './realm.ts';

export type NodeSeedAPI = Pick<Client['node'], 'getMany' | 'create'>;

export interface EnsureNodeInput {
    name: string;
    externalName: string;
    type: Node['type'];
    /**
     * Realm the node must belong to. Unset leaves the choice to the Hub, which
     * places a new node in the realm of the authenticated actor.
     */
    realm?: ResolvedRealm;
}

/**
 * Find the node by name or create it.
 *
 * Without a realm, any node with the given name is reused. With a realm, only a
 * node in that realm is reused: the Hub accepts `realmId` on create only, so a
 * node that exists under the same name in another realm cannot be moved and is
 * reported instead of being reused. Creating a second one next to it is not an
 * option either, as it would derive the same `externalName`, which the Hub keeps
 * unique per registry.
 */
export async function ensureNode(api: NodeSeedAPI, input: EnsureNodeInput, log: Logger): Promise<Node> {
    const {
        name,
        externalName,
        type,
        realm,
    } = input;

    const { data: nodes } = await api.getMany({ filters: { name: [name] } });
    const sameName = nodes.filter((n) => n.name === name);

    if (!realm) {
        const existingNode = sameName[0];
        if (existingNode) {
            log.info(`Node "${name}" already exists (${existingNode.id}).`);
            return existingNode;
        }

        log.info(`Creating node "${name}" (externalName: ${externalName})...`);
        const { data: createdNode } = await api.create({
            name,
            externalName,
            type,
        });
        log.info(`Created node: ${createdNode.id}`);
        return createdNode;
    }

    const realmLabel = `"${realm.name}" (${realm.id})`;

    const existingNode = sameName.find((n) => n.realmId === realm.id);
    if (existingNode) {
        log.info(`Node "${name}" already exists in realm ${realmLabel} (${existingNode.id}).`);
        return existingNode;
    }

    if (sameName.length > 0) {
        const otherRealms = sameName.map((n) => n.realmId).join(', ');
        throw new Error(
            `Node "${name}" already exists in another realm (${otherRealms}), not in realm ${realmLabel}. ` +
            'The realm of a node can only be set when it is created; delete the node first to recreate it there.',
        );
    }

    log.info(`Creating node "${name}" in realm ${realmLabel} (externalName: ${externalName})...`);
    const { data: createdNode } = await api.create({
        name,
        externalName,
        type,
        realmId: realm.id,
    });
    log.info(`Created node: ${createdNode.id}`);
    return createdNode;
}
