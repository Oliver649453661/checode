// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import { isWindowsAbsolutePath } from "./path.ts";

/** Data roots can belong to a different operating system than the process displaying them. */
export const pathForRoot = (root: string): typeof NodePath.posix =>
  isWindowsAbsolutePath(root) ? NodePath.win32 : NodePath.posix;
