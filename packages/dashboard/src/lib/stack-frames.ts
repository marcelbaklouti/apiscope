export type EditorChoice = 'vscode' | 'cursor' | 'webstorm' | 'none'

export const editorLabels: Record<EditorChoice, string> = {
  vscode: 'VS Code',
  cursor: 'Cursor',
  webstorm: 'WebStorm',
  none: 'no links'
}

export interface StackLine {
  text: string
  location: { file: string; line: number; column: number } | null
  isLibraryFrame: boolean
}

const locationPattern = /\(?((?:file:\/\/)?(?:\/|[A-Za-z]:[\\/])[^()]*?):(\d+):(\d+)\)?\s*$/

function normalizeFilePath(rawPath: string): string {
  if (!rawPath.startsWith('file://')) return rawPath
  try {
    return decodeURIComponent(new URL(rawPath).pathname).replace(/^\/([A-Za-z]:\/)/, '$1')
  } catch {
    return rawPath.slice('file://'.length)
  }
}

export function parseStack(stack: string): StackLine[] {
  return stack.split('\n').map((text) => {
    const match = locationPattern.exec(text)
    const isLibraryFrame = text.includes('node_modules') || text.includes('node:internal') || text.includes('(node:')
    if (match === null || match[1] === undefined || match[2] === undefined || match[3] === undefined) {
      return { text, location: null, isLibraryFrame }
    }
    return {
      text,
      location: { file: normalizeFilePath(match[1]), line: Number(match[2]), column: Number(match[3]) },
      isLibraryFrame
    }
  })
}

export function editorUrl(editor: EditorChoice, location: { file: string; line: number; column: number }): string | null {
  const pathWithoutLeadingSlash = location.file.replace(/\\/g, '/').replace(/^\//, '')
  if (editor === 'vscode') return `vscode://file/${pathWithoutLeadingSlash}:${location.line}:${location.column}`
  if (editor === 'cursor') return `cursor://file/${pathWithoutLeadingSlash}:${location.line}:${location.column}`
  if (editor === 'webstorm') {
    return `webstorm://open?file=${encodeURIComponent(location.file)}&line=${location.line}&column=${location.column}`
  }
  return null
}
