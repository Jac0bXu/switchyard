// A small Markdown renderer that only ever creates DOM nodes, so agent output can never inject HTML.
const el = (tag, ...children) => {
  const node = document.createElement(tag)
  node.append(...children)
  return node
}

function inline(text) {
  const out = []
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g
  let last = 0
  for (const m of text.matchAll(pattern)) {
    out.push(text.slice(last, m.index))
    if (m[1]) out.push(el("code", m[1]))
    else if (m[2]) out.push(el("strong", m[2]))
    else {
      const a = el("a", m[3])
      Object.assign(a, { href: m[4], target: "_blank", rel: "noopener noreferrer", title: m[4] })
      out.push(a)
    }
    last = m.index + m[0].length
  }
  out.push(text.slice(last))
  return out
}

export function markdown(source) {
  const root = document.createDocumentFragment()
  const lines = source.split("\n")
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]
    if (/^\s*```/.test(line)) {
      const code = []
      while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i])
      i++
      root.append(el("pre", el("code", code.join("\n"))))
    } else if (/^#{1,6}\s/.test(line)) {
      root.append(el("h4", ...inline(line.replace(/^#+\s+/, ""))))
      i++
    } else if (/^\s*([-*]|\d+\.)\s/.test(line)) {
      const list = el(/^\s*\d/.test(line) ? "ol" : "ul")
      while (i < lines.length && /^\s*([-*]|\d+\.)\s/.test(lines[i]))
        list.append(el("li", ...inline(lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, ""))))
      root.append(list)
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      root.append(el("hr"))
      i++
    } else if (!line.trim()) i++
    else {
      const text = []
      while (i < lines.length && lines[i].trim() && !/^\s*(```|#{1,6}\s|[-*]\s|\d+\.\s|-{3,}\s*$)/.test(lines[i])) text.push(lines[i++])
      // A line such as "#tag" that starts like a block but is not one.
      if (!text.length) text.push(lines[i++])
      root.append(el("p", ...inline(text.join("\n"))))
    }
  }
  return root
}
