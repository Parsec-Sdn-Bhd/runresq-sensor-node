export interface PiiRule {
    kind: 'field_name' | 'value_pattern';
    pattern: string;
}

export interface Scrubber {
    scrub(value: unknown): unknown;
    scrubHeaders(headers: Record<string, unknown>): Record<string, unknown>;
    scrubText(text: string, maxBytes?: number): string;
    scrubStructural(value: unknown): unknown;
    /** Throws when the file cannot be cleaned: send nothing then. */
    scrubFile(text: string, budgetMs?: number): string;
    takeRedacted(): number;
}

export const REDACTED: '[REDACTED]';
export function createScrubber(options?: { budgetMs?: number; rules?: PiiRule[] }): Scrubber;
export function credentialHeader(name: string): boolean;
export function normalised(key: string): string;
