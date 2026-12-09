/** What a node is, read from its type and properties alone. */

import type { Node } from '@portfolio-blog/schema-ts';
import { isRecord } from './records.js';

/** Whether `node` is a link block: an `interactive` node whose children all go to one address. */
export function isLinkBlock(node: Node): boolean {
  return node.type === 'interactive' && isRecord(node.properties) && node.properties.kind === 'link';
}
