import {
  BookOpenIcon,
  BotIcon,
  CloudCogIcon,
  Code2Icon,
  DatabaseIcon,
  FlaskConicalIcon,
  FolderCodeIcon,
  Gamepad2Icon,
  GitBranchIcon,
  Globe2Icon,
  ImageIcon,
  Layers3Icon,
  MonitorIcon,
  MusicIcon,
  PackageIcon,
  RocketIcon,
  ServerIcon,
  ShieldCheckIcon,
  ShoppingBagIcon,
  SmartphoneIcon,
  TerminalIcon,
  WorkflowIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";
import { createElement } from "react";

const POPULAR_PROJECT_ICON_COMPONENTS: Readonly<Record<string, LucideIcon>> = {
  "folder-code": FolderCodeIcon,
  "code-2": Code2Icon,
  terminal: TerminalIcon,
  "globe-2": Globe2Icon,
  server: ServerIcon,
  database: DatabaseIcon,
  bot: BotIcon,
  smartphone: SmartphoneIcon,
  monitor: MonitorIcon,
  "cloud-cog": CloudCogIcon,
  package: PackageIcon,
  "book-open": BookOpenIcon,
  "flask-conical": FlaskConicalIcon,
  "shield-check": ShieldCheckIcon,
  rocket: RocketIcon,
  "gamepad-2": Gamepad2Icon,
  music: MusicIcon,
  image: ImageIcon,
  "shopping-bag": ShoppingBagIcon,
  "git-branch": GitBranchIcon,
  workflow: WorkflowIcon,
  wrench: WrenchIcon,
  "layers-3": Layers3Icon,
};

/** Checks whether a curated project icon can render synchronously without loading all Lucide exports. */
export function isPopularProjectIconName(name: string): boolean {
  return Object.hasOwn(POPULAR_PROJECT_ICON_COMPONENTS, name);
}

/** Renders a curated project icon synchronously, avoiding the 530 KB full Lucide bundle on cold boot. */
export function PopularProjectIcon(props: { name: string; className: string }) {
  const icon = POPULAR_PROJECT_ICON_COMPONENTS[props.name] ?? FolderCodeIcon;
  return createElement(icon, { className: props.className });
}
