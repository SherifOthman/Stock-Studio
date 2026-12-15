export function revealActiveTab(element: HTMLElement | null) {
  element?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}
