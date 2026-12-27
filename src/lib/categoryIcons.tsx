import {
  BookMarked,
  BookOpen,
  Bookmark,
  Compass,
  FileText,
  Folder,
  Heart,
  Layers,
  Library,
  Scroll,
  Sparkles,
  Star,
  type LucideIcon,
} from "lucide-react";

export interface CategoryIconOption {
  id: string;
  label: string;
  Icon: LucideIcon;
}

export const CATEGORY_ICON_OPTIONS: ReadonlyArray<CategoryIconOption> = [
  { id: "book", label: "Book", Icon: BookOpen },
  { id: "book-marked", label: "Marked Book", Icon: BookMarked },
  { id: "layers", label: "Volumes", Icon: Layers },
  { id: "file-text", label: "Document", Icon: FileText },
  { id: "library", label: "Library", Icon: Library },
  { id: "scroll", label: "Scroll", Icon: Scroll },
  { id: "sparkles", label: "Sparkles", Icon: Sparkles },
  { id: "star", label: "Star", Icon: Star },
  { id: "heart", label: "Heart", Icon: Heart },
  { id: "bookmark", label: "Bookmark", Icon: Bookmark },
  { id: "compass", label: "Compass", Icon: Compass },
  { id: "folder", label: "Folder", Icon: Folder },
];

const ICON_MAP = new Map<string, LucideIcon>(
  CATEGORY_ICON_OPTIONS.map((opt) => [opt.id, opt.Icon])
);

export function resolveCategoryIconComponent(
  icon: string | null | undefined,
  kind?: string
): LucideIcon {
  if (icon) {
    const matched = ICON_MAP.get(icon.trim().toLowerCase());
    if (matched) return matched;
  }
  switch (kind) {
    case "manga":
    case "comic":
      return Layers;
    case "document":
      return FileText;
    default:
      return BookOpen;
  }
}

export function CategoryIcon({
  icon,
  kind,
  size = 15,
}: {
  icon?: string | null;
  kind?: string;
  size?: number;
}) {
  const Icon = resolveCategoryIconComponent(icon, kind);
  return <Icon size={size} strokeWidth={1.75} aria-hidden="true" />;
}
