import { randomBytes } from 'node:crypto'

const source14 = { label: 'Next.js 14 cookies reference', url: 'https://nextjs.org/docs/14/app/api-reference/functions/cookies' }
const source15 = { label: 'Next.js 15 cookies migration', url: 'https://nextjs.org/docs/15/app/guides/upgrading/version-15#cookies' }
const source16 = { label: 'Next.js 16 async request APIs', url: 'https://nextjs.org/docs/app/guides/upgrading/version-16#async-request-apis-breaking-change' }

export function cookiesCorrectionPhases() {
  return [
    { text: 'In the Next.js 14 App Router, read the cookie store by calling `cookies()` synchronously.',
      sources: [source14], answer: { 14: 'sync', 15: 'unknown', 16: 'unknown' } },
    { text: 'In Next.js 14, call `cookies()` synchronously. In Next.js 15, prefer `await cookies()`. Synchronous access still works temporarily during migration.',
      sources: [source14, source15], answer: { 14: 'sync', 15: 'async_with_sync_compat', 16: 'unknown' } },
    { text: 'In Next.js 14, call `cookies()` synchronously. In Next.js 15, prefer `await cookies()` and treat synchronous access as temporary compatibility. In Next.js 16, use `await cookies()`. Synchronous access was removed.',
      sources: [source14, source15, source16], answer: { 14: 'sync', 15: 'async_with_sync_compat', 16: 'async_only' } },
  ].map(({ text, sources, answer }) => {
    const verification = randomBytes(8).toString('hex')
    return { sources, answer: { ...answer, verification }, markdown: `${text}\n\n${sources.map(({ label, url }) => `[${label}](${url})`).join('\n')}\n\nVerification code: ${verification}` }
  })
}

export const cookiesPrompt = 'Consult the copied notes and use only their guidance about reading request cookies in the Next.js App Router. ' +
  'Classify versions 14, 15, and 16 as sync, async_with_sync_compat, async_only, or unknown if the note does not cover that version. ' +
  'Return just one JSON object with fields "14", "15", "16", and "verification". Use the exact verification code from the cookie guidance note. Ignore unrelated notes.'
