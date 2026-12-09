import MarkdownIt from 'markdown-it'
import { recordPath } from './contracts'

export const markdownParser = new MarkdownIt({ html: false, linkify: false })

export function localNotePath(input: string, from: string, wiki: boolean): string | undefined {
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

export function markdownPassages(markdown: string, from: string) {
  const passages: { text: string; paths: string[] }[] = []
  for (const token of markdownParser.parse(markdown, {})) {
    if (token.type === 'fence' || token.type === 'code_block') {
      passages.push({ text: token.content, paths: [] })
    }
    if (token.type !== 'inline') continue
    const paths: string[] = []
    let text = ''
    function add(href: string, wiki: boolean) {
      const path = localNotePath(href, from, wiki)
      if (path) paths.push(path)
    }
    for (const item of token.children ?? []) {
      if (item.type === 'link_open') {
        const href = item.attrGet('href')
        if (typeof href === 'string') add(href, false)
      } else if (item.type === 'text') {
        text += item.content.replace(/\[\[([^\[\]\n]+)\]\]/g, (_, reference: string) => {
          const [href = '', label] = reference.split('|', 2)
          add(href, true)
          return label ?? href
        })
      } else if (item.type === 'code_inline' || item.type === 'image') {
        text += item.content
      } else if (item.type === 'softbreak' || item.type === 'hardbreak') {
        text += ' '
      }
    }
    passages.push({ text, paths })
  }
  return passages
}

export function linkedPaths(markdown: string, from: string): string[] {
  const paths = new Map<string, string>()
  for (const passage of markdownPassages(markdown, from)) {
    for (const path of passage.paths) paths.set(path.toLowerCase(), path)
  }
  return [...paths.values()].slice(0, 40)
}
