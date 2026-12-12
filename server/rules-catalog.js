// Default AI alert rules, seeded on first run. Each rule is a plain-language condition the
// vision model evaluates on every analyzed frame. Users can edit them or add their own.
const r = (group, key, name, description, prompt, severity, extra = {}) =>
  ({ group, key, name, description, prompt, severity, enabled: false, cooldownSec: 180, minConfidence: 0.65,
     schedule: { mode: 'always', start: '22:00', end: '06:00' }, ...extra });

export const RULE_GROUPS = [
  'Loss prevention & theft',
  'Security & safety',
  'Store operations',
  'Custom'
];

export const DEFAULT_RULES = [
  r(RULE_GROUPS[0], 'shoplift', 'Shoplifting detection', 'Concealment and suspicious handling of merchandise.',
    'A person is concealing merchandise in clothing, a bag or a pocket, or leaving with unpaid items.', 'critical'),
  r(RULE_GROUPS[0], 'grazing', 'Grazing detection', 'Customers opening or eating products before purchase.',
    'A customer is opening, eating or drinking a product in the store before paying.', 'warning'),
  r(RULE_GROUPS[0], 'cash', 'Suspicious cash movement', 'Cash taken from the register outside a sale.',
    'Someone is taking cash out of the cash register or drawer with no customer transaction happening.', 'critical'),
  r(RULE_GROUPS[1], 'intrusion', 'Intrusion and loitering', 'Unauthorized entry or long presence in a zone.',
    'A person is in a restricted or closed area, climbing a fence, forcing a door, or loitering suspiciously.', 'warning',
    { schedule: { mode: 'hours', start: '22:00', end: '06:00' } }),
  r(RULE_GROUPS[1], 'behavior', 'Behavior detection', 'Falls, slips, fights and violence.',
    'A person has fallen and is lying on the ground, or people are fighting, pushing or acting violently.', 'critical'),
  r(RULE_GROUPS[1], 'weapon', 'Weapon detection', 'Visible guns, knives or other weapons.',
    'A person is holding or displaying a gun, knife or other weapon.', 'critical', { minConfidence: 0.7 }),
  r(RULE_GROUPS[1], 'fire', 'Fire and smoke', 'Flames or smoke in view.',
    'There are visible flames or smoke in the scene.', 'critical'),
  r(RULE_GROUPS[1], 'abandoned', 'Abandoned item', 'Bags or packages left unattended.',
    'A bag, backpack or package is left on the floor with no person near it.', 'warning'),
  r(RULE_GROUPS[2], 'crowd', 'Crowding detection', 'Crowd density above a limit.',
    'More than 8 people are in view at the same time.', 'info'),
  r(RULE_GROUPS[2], 'unattended', 'Unattended counter', 'Counter left without staff while customers wait.',
    'A customer is waiting at the counter and no employee is behind the counter.', 'warning'),
  r(RULE_GROUPS[2], 'spill', 'Spill detection', 'Liquid spills and floor hazards.',
    'There is a liquid spill, broken glass or another slip hazard on the floor.', 'warning'),
  r(RULE_GROUPS[3], 'keyword', 'Keyword alert', 'Describe in plain words what to watch for.',
    'A person carrying a gas can away from the pumps.', 'info')
];
