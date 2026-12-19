import { locales } from './config.mjs';
export { locales, defaultLocale, localeLabels } from './config.mjs';
export type Locale = typeof locales[number];
export function isLocale(value: string): value is Locale { return locales.some(locale => locale === value); }
