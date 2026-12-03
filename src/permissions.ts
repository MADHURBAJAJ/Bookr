// The single source of truth for who can do what. Every business-scoped route names one action,
// and the server checks it against the caller's role in that business on every request.

export const ROLES = ['owner', 'accountant', 'entry_staff', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  owner: 'Owner',
  accountant: 'Accountant',
  entry_staff: 'Entry staff',
  viewer: 'Viewer',
};

const ALL: readonly Role[] = ROLES;
const OWNER: readonly Role[] = ['owner'];
const BOOKS: readonly Role[] = ['owner', 'accountant'];
const PREPARERS: readonly Role[] = ['owner', 'accountant', 'entry_staff'];

// Matches the "What each role can do" table in the Users and roles design.
// Later-phase actions are listed now so the matrix is tested in one place.
export const PERMISSIONS = {
  'business.view': ALL,
  'business.edit': OWNER,
  'members.manage': OWNER,
  'accounts.view': ALL,
  'accounts.edit': BOOKS,
  'heads.view': ALL,
  'heads.edit': BOOKS,
  'rules.edit': BOOKS,
  'rows.upload': PREPARERS,
  'rows.edit': PREPARERS,
  'rows.approve': BOOKS,
  'bank.link': BOOKS,
  // Booking money received past the booking gate ("Book anyway", with a reason): Owner or Accountant (25 Nov 2026).
  'bank.book_anyway': BOOKS,
  'export.run': BOOKS,
  'reports.view': ['owner', 'accountant', 'viewer'],
  // Phase 2: daily sales. See docs/phase2-context.md, "New permission actions".
  'sales.view': ALL,
  'sales.import': PREPARERS,
  'sales.decide': BOOKS,
  'shift.reopen': OWNER,
  // Booking a cash shortage: Owner or Accountant (18 Nov 2026).
  'cash.writeoff': BOOKS,
  // WhatsApp inbox (24 Nov 2026): reviewing guest payment photos and choosing the groups read.
  'wa.review': BOOKS,
  // Bookr posting ticks and questions in a WhatsApp group from the reception number (29 Nov 2026): the owner's risk to take.
  'wa.post': OWNER,
  // The restaurant POS (approved 14 Nov 2026): connecting one is Owner work; its bills are seen with sales.view.
  'pos.link': OWNER,
  // Payment proof (30 Nov 2026): staff add screenshots in the XOXO Staff app (through the POS key); the Owner and
  // Accountant see the same in Bookr, add one themselves, and close what staff explained.
  'proof.review': BOOKS,
  // Full accounts (3 Dec 2026): the double-entry books (Day book, Ledgers, Opening, Sales sections) are for the Owner and Accountant.
  'ledger.view': BOOKS,
  'ledger.post': BOOKS,
} as const satisfies Record<string, readonly Role[]>;

export type Action = keyof typeof PERMISSIONS;

export function can(role: Role, action: Action): boolean {
  return (PERMISSIONS[action] as readonly Role[]).includes(role);
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export function actionsFor(role: Role): Action[] {
  return (Object.keys(PERMISSIONS) as Action[]).filter((a) => can(role, a));
}
