import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultLocale } from '../src/lib/i18n/config.mjs';

export function checkTranslation(doc, current) {
  if (!/^[a-f0-9]{64}$/.test(doc.translatedFrom)) throw new Error(`Missing source revision for ${doc.locale}/${doc.slug}`);
  if (doc.translatedFrom !== current && doc.acknowledgedSource !== current) {
    throw new Error(`Stale translation ${doc.locale}/${doc.slug}. Review English SHA-256 ${current} and update translatedFrom or acknowledge this specific revision.`);
  }
}

export async function validateTranslations(root, documents) {
  for (const doc of documents) {
    if (doc.locale === defaultLocale || doc.status !== 'ready') continue;
    const source = await readFile(join(root, defaultLocale, doc.slug + '.mdx'));
    const translation = await readFile(join(root, doc.locale, doc.slug + '.mdx'), 'utf8');
    const body = translation.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/^#.*$/gm, '').trim();
    if (body.split(/\n/).filter(line => line.trim()).length < 2) {
      throw new Error(`Translation stub marked ready: ${doc.locale}/${doc.slug}. Mark this locale as draft.`);
    }
    const translatedFrom = doc.translatedFrom === 'generated'
      ? translation.match(/^\{\/\* English SHA-256: ([a-f0-9]{64}) \*\/\}$/m)?.[1] : doc.translatedFrom;
    checkTranslation({ ...doc, translatedFrom }, createHash('sha256').update(source).digest('hex'));
  }
}
