/** One runtime file: its path in the site and its content. */
export interface BuiltFile {
  path: string;
  content: string;
}

/** The runtime's files, the boot script first; with `sourcemap`, unminified and with inline source maps. */
export function runtimeFiles(options?: { sourcemap?: boolean }): Promise<BuiltFile[]>;
