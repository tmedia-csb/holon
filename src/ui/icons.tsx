// The icons a view or a template can carry: flat, two-tone, and all one colour, so they sit with the rest of the interface.
// Each is stored as the emoji it replaced. That keeps every workspace made before this change, and anything an agent
// sets through the API, working as it is: only the drawing changed, not the data.
import {
  AirplaneTilt, Books, CalendarBlank, ChartLineUp, CheckCircle, Compass, CurrencyDollar, Envelope, Eyes, FilmSlate, Fire, Flask, FolderOpen, GearSix,
  Heart, Hourglass, House, Lightbulb, Lightning, Megaphone, Package, Phone, Plant, PushPin, Receipt, Repeat, Robot, ShoppingCart, Star, Sun, Target,
  User, Wrench, type Icon,
} from '@phosphor-icons/react';
import { cn } from './kit';

const ICONS: { key: string; name: string; Icon: Icon }[] = [
  { key: '☀️', name: 'Sun', Icon: Sun },
  { key: '🗓️', name: 'Calendar', Icon: CalendarBlank },
  { key: '👤', name: 'Person', Icon: User },
  { key: '🤖', name: 'Agent', Icon: Robot },
  { key: '👀', name: 'Review', Icon: Eyes },
  { key: '🗂️', name: 'Folders', Icon: FolderOpen },
  { key: '💵', name: 'Money', Icon: CurrencyDollar },
  { key: '📣', name: 'Megaphone', Icon: Megaphone },
  { key: '⚙️', name: 'Gear', Icon: GearSix },
  { key: '🔁', name: 'Repeat', Icon: Repeat },
  { key: '✅', name: 'Done', Icon: CheckCircle },
  { key: '⭐', name: 'Star', Icon: Star },
  { key: '🔥', name: 'Fire', Icon: Fire },
  { key: '🎯', name: 'Target', Icon: Target },
  { key: '📌', name: 'Pin', Icon: PushPin },
  { key: '📦', name: 'Package', Icon: Package },
  { key: '🧾', name: 'Receipt', Icon: Receipt },
  { key: '🛒', name: 'Cart', Icon: ShoppingCart },
  { key: '📈', name: 'Chart', Icon: ChartLineUp },
  { key: '💡', name: 'Idea', Icon: Lightbulb },
  { key: '🧪', name: 'Test', Icon: Flask },
  { key: '🏠', name: 'Home', Icon: House },
  { key: '❤️', name: 'Heart', Icon: Heart },
  { key: '✈️', name: 'Travel', Icon: AirplaneTilt },
  { key: '📚', name: 'Books', Icon: Books },
  { key: '🎬', name: 'Film', Icon: FilmSlate },
  { key: '🛠️', name: 'Tools', Icon: Wrench },
  { key: '🧭', name: 'Compass', Icon: Compass },
  { key: '🌱', name: 'Plant', Icon: Plant },
  { key: '⏳', name: 'Hourglass', Icon: Hourglass },
  { key: '📞', name: 'Phone', Icon: Phone },
  { key: '✉️', name: 'Mail', Icon: Envelope },
  { key: '⚡', name: 'Lightning', Icon: Lightning },
];

// An emoji may or may not carry the "draw me in colour" mark (U+FE0F). Compare without it.
const bare = (s: string) => s.replace(/️/g, '');
const BY_KEY = new Map(ICONS.map((i) => [bare(i.key), i]));

/** The values to offer in an icon picker, in order. */
export const ICON_KEYS: string[] = ICONS.map((i) => i.key);

/** A plain name for an icon, for a tooltip or a screen reader. */
export const iconName = (key: string): string => BY_KEY.get(bare(key))?.name ?? 'Icon';

/**
 * A view's or a template's icon, drawn in the colour of the text around it.
 * A stored value outside this set (an emoji an agent set through the API) is drawn in grey, so it still sits with the rest.
 */
export function Glyph({ value, size = 16, className }: { value: string | null | undefined; size?: number; className?: string }) {
  if (!value) return null;
  const hit = BY_KEY.get(bare(value));
  if (hit) return <hit.Icon weight="duotone" size={size} className={cn('shrink-0', className)} aria-label={hit.name} />;
  return (
    <span className={cn('inline-block shrink-0 leading-none opacity-80 grayscale', className)} style={{ fontSize: Math.round(size * 0.88) }} aria-hidden="true">
      {value}
    </span>
  );
}
