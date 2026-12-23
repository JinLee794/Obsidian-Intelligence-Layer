/**
 * OIL — Frontmatter parser
 *
 * The only module that imports gray-matter. Notes are data from outside this
 * process, so frontmatter is limited to data formats (YAML, JSON). A block that
 * names a script language is malformed, like any other block that fails to parse.
 *
 * Set on the library's shared engine table rather than passed per call, so no
 * call site can leave it out.
 */

import matter from "gray-matter";

const { engines } = matter as unknown as { engines: Record<string, unknown> };

engines.javascript = {
  parse(): never {
    throw new Error("JavaScript frontmatter is not supported");
  },
};

export default matter;
