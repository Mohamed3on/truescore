export const numberLabel = (value: number) => value.toLocaleString();

export const counted = (value: number, noun: string) => `${numberLabel(value)} ${noun}${value === 1 ? '' : 's'}`;

export function resultNode<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.textContent = text;

  if (className) element.className = className;

  return element;
}

export function resultButton(text: string, type: 'button' | 'submit' = 'button') {
  const button = resultNode('button', text, 'shared-button');
  button.type = type;

  return button;
}
