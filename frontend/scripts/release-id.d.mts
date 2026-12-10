/** `scripts/release-id.mjs` 的类型声明，供 vite.config.ts / vue-tsc 使用。 */

export declare const FRONTEND_ROOT: string

export declare function listReleaseInputs(root?: string): string[]

export declare function computeReleaseId(root?: string): string

export declare function resolveReleaseId(root?: string): string
