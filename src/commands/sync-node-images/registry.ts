/*
 * Copyright (c) 2026.
 * For the full copyright and license information,
 * view the LICENSE file that was distributed with this source code.
 */

const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const HELM_CONFIG = 'application/vnd.cncf.helm.config.v1+json';

/**
 * Anonymous read access to an OCI registry (bearer token flow of ghcr.io).
 */
export class OCIRegistry {
    protected token: string | undefined;

    /**
     * @param baseURL registry API base URL, e.g. https://ghcr.io
     */
    constructor(protected baseURL: string) {}

    async listTags(repository: string): Promise<string[]> {
        const tags: string[] = [];
        let path: string | undefined = `${repository}/tags/list?n=1000`;
        while (path) {
            const response = await this.get(path);
            const data = await response.json() as { tags?: string[] | null };
            tags.push(...(data.tags ?? []));
            // Link: </v2/<repository>/tags/list?last=...>; rel="next"
            path = /<[^>]*?\/v2\/([^>]+)>/.exec(response.headers.get('link') ?? '')?.[1];
        }
        return tags;
    }

    /**
     * The annotations of a Helm chart stored as OCI artifact (Chart.yaml metadata).
     */
    async getChartAnnotations(repository: string, version: string): Promise<Record<string, string>> {
        const manifest = await (await this.get(`${repository}/manifests/${version}`, OCI_MANIFEST)).json();
        const config = manifest?.config ?? {};
        if (config.mediaType !== HELM_CONFIG) {
            throw new Error(`${repository}:${version} is not a Helm chart (${config.mediaType})`);
        }
        const chart = await (await this.get(`${repository}/blobs/${config.digest}`)).json();
        return chart?.annotations ?? {};
    }

    protected async get(path: string, accept?: string, retry = true): Promise<Response> {
        const url = `${this.baseURL}/v2/${path}`;
        const headers: Record<string, string> = {};
        if (accept) {
            headers.Accept = accept;
        }
        if (this.token) {
            headers.Authorization = `Bearer ${this.token}`;
        }

        let response = await fetch(url, { headers, redirect: 'manual' });
        // Blob downloads redirect to storage that rejects the registry token.
        const location = response.headers.get('location');
        if (response.status >= 300 && response.status < 400 && location) {
            response = await fetch(new URL(location, url));
        }

        // Tokens are scoped to one repository: fetch the one the challenge asks for.
        if (response.status === 401 && retry && await this.login(response.headers.get('www-authenticate') ?? '')) {
            return this.get(path, accept, false);
        }
        if (!response.ok) {
            throw new Error(`GET ${url}: HTTP ${response.status}`);
        }
        return response;
    }

    protected async login(challenge: string): Promise<boolean> {
        const params = Object.fromEntries(Array.from(challenge.matchAll(/(\w+)="([^"]*)"/g), ([, key, value]) => [key, value]));
        if (!challenge.toLowerCase().startsWith('bearer ') || !params.realm) {
            return false;
        }
        const { realm, ...query } = params;
        const response = await fetch(`${realm}?${new URLSearchParams(query as Record<string, string>)}`);
        if (!response.ok) {
            throw new Error(`GET ${realm}: HTTP ${response.status}`);
        }
        const data = await response.json();
        this.token = data.token || data.access_token;
        return !!this.token;
    }
}
