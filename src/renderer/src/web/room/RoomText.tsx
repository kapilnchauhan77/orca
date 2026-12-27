import { ChevronRight } from 'lucide-react'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { useTranslate } from '@/i18n/use-translate'

type Block = { start: number; text: string; codeLines?: number }

// Only recognize complete line-delimited fences. All guest and agent text stays inert.
function splitFences(text: string): Block[] {
  if (!text.includes('```')) {
    return [{ start: 0, text }]
  }
  const lines = text.split(/\r?\n/)
  const blocks: Block[] = []
  let start = 0
  let open = -1
  for (const [index, line] of lines.entries()) {
    if (open < 0) {
      if (/^```[\w.+#-]*\s*$/.test(line)) {
        open = index
      }
    } else if (line.trimEnd() === '```') {
      if (start < open) {
        blocks.push({ start, text: lines.slice(start, open).join('\n') })
      }
      blocks.push({
        start: open,
        text: lines.slice(open + 1, index).join('\n'),
        codeLines: index - open - 1
      })
      start = index + 1
      open = -1
    }
  }
  if (start < lines.length) {
    blocks.push({ start, text: lines.slice(start).join('\n') })
  }
  return blocks
}

function MessageBlock({ block }: { block: Block }) {
  const t = useTranslate()
  if (block.codeLines === undefined) {
    return (
      <p dir="auto" className="whitespace-pre-wrap">
        {block.text}
      </p>
    )
  }
  const code = (
    <pre
      dir="ltr"
      className="scrollbar-sleek max-h-72 overflow-auto rounded-md bg-muted p-3 font-mono text-xs leading-5 text-foreground"
    >
      <code>{block.text}</code>
    </pre>
  )
  if (block.codeLines <= 12) {
    return code
  }
  return (
    <Collapsible>
      <CollapsibleTrigger variant="summary" className="justify-start">
        <ChevronRight className="size-4 group-data-[state=open]:rotate-90" />
        {t('bots.room.codeLines', '{{count}} lines of code', {
          count: block.codeLines,
          defaultValue_one: '{{count}} line of code'
        })}
      </CollapsibleTrigger>
      <CollapsibleContent>{code}</CollapsibleContent>
    </Collapsible>
  )
}

export function RoomText({ text }: { text: string }) {
  return (
    <div className="space-y-2">
      {splitFences(text).map((block) => (
        <MessageBlock key={block.start} block={block} />
      ))}
    </div>
  )
}
