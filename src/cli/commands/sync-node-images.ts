/*
 * Copyright (c) 2026.
 * For the full copyright and license information,
 * view the LICENSE file that was distributed with this source code.
 */

import { defineCommand } from 'citty';
import { syncNodeImagesCommand } from '../../commands/sync-node-images/index.ts';

export function defineCLISyncNodeImagesCommand() {
    return defineCommand({
        meta: {
            name: 'sync-node-images',
            description: 'Mirror the images of the released flame-node charts into a Harbor project',
        },
        async run() {
            const harborURL = process.env.HARBOR_URL;
            const harborPassword = process.env.HARBOR_PASSWORD;
            if (!harborURL || !harborPassword) {
                throw new Error('HARBOR_URL and HARBOR_PASSWORD env vars are required.');
            }

            const result = await syncNodeImagesCommand({
                harborURL,
                harborUsername: process.env.HARBOR_USERNAME || 'admin',
                harborPassword,
                minVersion: process.env.NODE_CHART_MIN_VERSION,
                dryRun: process.env.DRY_RUN === 'true',
            });

            if (result.errors.length > 0) {
                process.exit(1);
            }
        },
    });
}
