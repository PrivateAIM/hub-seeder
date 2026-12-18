/*
 * Copyright (c) 2026.
 * For the full copyright and license information,
 * view the LICENSE file that was distributed with this source code.
 */

export const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

const IMAGE_LINE_PATTERN = /^\s*(?:-\s+)?image:\s*["']?([^"'\s]+)["']?\s*$/;

export interface ImageReference {
    registry: string;
    repository: string;
    tag: string;
}

/**
 * Splits an image reference into registry, repository and tag the way container runtimes
 * resolve it: busybox:1.37 -> docker.io, library/busybox, 1.37.
 * Same rules as the helm repository's .github/scripts/chart-images.py.
 *
 * @throws Error when the reference has no pinned tag (none, "latest", or a digest only).
 */
export function parseImageReference(reference: string): ImageReference {
    let name = reference.trim().split('@')[0] as string;
    let tag = '';
    if (name.slice(name.lastIndexOf('/') + 1).includes(':')) {
        const index = name.lastIndexOf(':');
        tag = name.slice(index + 1);
        name = name.slice(0, index);
    }

    const parts = name.split('/');
    const first = parts[0] as string;
    let registry = 'docker.io';
    let repository = name;
    if (parts.length > 1 && (first.includes('.') || first.includes(':') || first === 'localhost')) {
        registry = first;
        repository = parts.slice(1).join('/');
    }

    if (registry === 'index.docker.io' || registry === 'registry-1.docker.io') {
        registry = 'docker.io';
    }
    if (registry === 'docker.io' && !repository.includes('/')) {
        repository = `library/${repository}`;
    }
    if (!tag || tag === 'latest') {
        throw new Error(`${reference}: no pinned tag`);
    }

    return {
        registry, 
        repository, 
        tag, 
    };
}

/**
 * The artifacthub.io/images annotation is a YAML list of {name, image}. Only the image values
 * are needed, so a line match is enough and no YAML parser is pulled in.
 */
export function parseImagesAnnotation(text: string): string[] {
    const images: string[] = [];
    for (const line of text.split(/\r?\n/)) {
        const match = IMAGE_LINE_PATTERN.exec(line);
        if (match) {
            images.push(match[1] as string);
        }
    }
    return images;
}

export function isReleaseVersion(version: string): boolean {
    return VERSION_PATTERN.test(version);
}

function versionParts(version: string): number[] {
    const match = VERSION_PATTERN.exec(version);
    if (!match) {
        throw new Error(`${version} is not a version (x.y.z)`);
    }
    return match.slice(1).map(Number);
}

export function compareVersions(a: string, b: string): number {
    const pa = versionParts(a);
    const pb = versionParts(b);
    for (let i = 0; i < 3; i++) {
        const diff = (pa[i] as number) - (pb[i] as number);
        if (diff !== 0) {
            return diff;
        }
    }
    return 0;
}

/**
 * Harbor tag filter matching exactly the given tags: "1.37" or "{1.37,1.38}".
 */
export function buildTagFilter(tags: Iterable<string>): string {
    const sorted = [...tags].sort();
    return sorted.length === 1 ? sorted[0] as string : `{${sorted.join(',')}}`;
}

export function buildPolicyName(project: string, registry: string, repository: string): string {
    return `${project}-${registry}-${repository}`
        .toLowerCase()
        .replace(/[^a-z0-9.-]+/g, '-')
        .replace(/^-+|-+$/g, '');
}
