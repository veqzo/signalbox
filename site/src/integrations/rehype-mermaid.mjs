function prepareDiagrams(node) {
  const [code] = node.children ?? [];
  if (node.tagName === 'pre' && code?.properties?.className?.includes('language-mermaid')) {
    // Keep the original text escaped in HTML and out of the syntax highlighter.
    node.properties = { className: ['sb-mermaid'] };
    node.children = code.children;
    return;
  }

  node.children?.forEach(prepareDiagrams);
}

export function rehypeMermaid() {
  return prepareDiagrams;
}
