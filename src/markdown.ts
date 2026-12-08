import MarkdownIt from 'markdown-it'
import { recordPath } from './contracts'

export const markdownParser = new MarkdownIt({ html: false, linkify: false })

function localNotePath(input: string, from: string, wiki: boolean): string | undefined {
  const href = input.split(/[?#]/, 1)[0]?.trim() ?? ''
  if (!href || href.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(href)) return undefined
  let decoded: string
  try {
    decoded = decodeURIComponent(href)
  } catch {
    return undefined
  }
  const parts = wiki || decoded.startsWith('/') ? [] : from.split('/').slice(0, -1)
  for (const part of decoded.replace(/^\//, '').split('/')) {
    if (part === '.') continue
    if (part === '..') {
      if (!parts.length) return undefined
      parts.pop()
    } else {
      parts.push(part)
    }
  }
  let path = parts.join('/')
  if (wiki && !path.toLowerCase().endsWith('.md')) path += '.md'
  const valid = recordPath.safeParse(path)
  if (valid.success && valid.data.toLowerCase() !== from.toLowerCase()) return valid.data
  return undefined
}

export function linkedPaths(markdown: string, from: string): string[] {
  const paths = new Map<string, string>()
  function add(href: string, wiki: boolean) {
    const path = localNotePath(href, from, wiki)
    if (path) paths.set(path.toLowerCase(), path)
  }
  for (const token of markdownParser.parse(markdown, {})) {
    for (const item of token.children ?? []) {
      if (item.type === 'link_open') {
        const href = item.attrGet('href')
        if (typeof href === 'string') add(href, false)
      }
      if (item.type === 'text') {
        for (const match of item.content.matchAll(/\[\[([^\[\]\n]+)\]\]/g)) {
          add(match[1]?.split('|', 1)[0] ?? '', true)
        }
      }
    }
  }
  return [...paths.values()].slice(0, 40)
}
