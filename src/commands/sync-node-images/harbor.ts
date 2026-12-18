/*
 * Copyright (c) 2026.
 * For the full copyright and license information,
 * view the LICENSE file that was distributed with this source code.
 */

import type { Logger } from '@privateaim/server-kit';

const PAGE_SIZE = 100;

export interface HarborResult<T = any> {
    status: number;
    data: T;
    /**
     * Id of a created resource, from the Location header.
     */
    id?: number;
}

/**
 * Minimal Harbor v2.0 API client (basic auth). In dry-run mode writes are logged, not sent.
 */
export class Harbor {
    protected baseURL: string;

    protected authorization: string;

    constructor(
        url: string,
        username: string,
        password: string,
        readonly dryRun: boolean,
        protected log: Logger,
    ) {
        this.baseURL = `${url.replace(/\/+$/, '')}/api/v2.0`;
        this.authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    }

    async call<T = any>(method: string, path: string, body?: unknown, ok: number[] = [200, 201]): Promise<HarborResult<T>> {
        if (this.dryRun && method !== 'GET' && method !== 'HEAD') {
            this.log.info(`  [dry-run] ${method} ${path} ${body !== undefined ? JSON.stringify(body) : ''}`);
            return { status: 0, data: undefined as T };
        }

        const headers: Record<string, string> = { Authorization: this.authorization, Accept: 'application/json' };
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
        }
        const response = await fetch(this.baseURL + path, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await response.text();
        if (!ok.includes(response.status)) {
            throw new Error(`${method} ${path}: HTTP ${response.status}: ${text.slice(0, 500)}`);
        }
        const id = /\/(\d+)\/*$/.exec(response.headers.get('location') ?? '')?.[1];
        return {
            status: response.status,
            data: (text.trim() ? JSON.parse(text) : undefined) as T,
            id: id ? Number(id) : undefined,
        };
    }

    async paged<T = any>(path: string): Promise<T[]> {
        const items: T[] = [];
        for (let page = 1; ; page++) {
            const { data } = await this.call<T[]>('GET', `${path}?page=${page}&page_size=${PAGE_SIZE}`);
            items.push(...(data ?? []));
            if (!data || data.length < PAGE_SIZE) {
                return items;
            }
        }
    }
}
