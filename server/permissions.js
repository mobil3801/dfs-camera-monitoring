// The one catalog of permissions: every module of the console and what each action on it allows. The server checks
// them (api.js ROUTES, admin.js), the browser gets the same catalog with the session (accounts.js) to hide what
// a user may not use, and the Admin Panel draws its permission matrix from it. A permission is "<module>.<action>".
// "manage" stands for every action of its module.
export const ACTIONS = ['view', 'create', 'edit', 'delete', 'manage', 'configure'];
export const ACTION_LABELS = { view: 'View', create: 'Create', edit: 'Edit', delete: 'Delete', manage: 'Manage', configure: 'Configure' };

const all = what => `Everything on ${what}, including what is added later`;
export const MODULES = [
  { id: 'cameras', label: 'Cameras', group: 'Monitoring', actions: {
    view: 'See recorders, cameras and their connection settings (DVR / NVR & Cameras)',
    create: 'Add recorders and cameras, import channels, find ONVIF devices',
    edit: 'Edit, test and scan recorders and cameras, set a camera\'s AI frames and detection settings',
    delete: 'Delete recorders and cameras',
    manage: all('recorders and cameras') } },
  { id: 'live', label: 'Live streaming', group: 'Monitoring', actions: {
    view: 'Watch live video and save snapshots',
    manage: all('live video') } },
  { id: 'recordings', label: 'Recordings', group: 'Monitoring', actions: {
    view: 'Play and download alert video clips (Playback)',
    configure: 'Change clip length, quality and how long clips are kept',
    manage: all('recordings') } },
  { id: 'ai', label: 'AI detection', group: 'Monitoring', actions: {
    view: 'See alert rules and AI status, use Ask AI',
    create: 'Add alert rules',
    edit: 'Edit alert rules and zones, run Analyze on a camera',
    delete: 'Delete alert rules',
    configure: 'Change AI keys, models, agents, monitoring settings and the POS feed',
    manage: all('AI detection') } },
  { id: 'alerts', label: 'Alerts', group: 'Monitoring', actions: {
    view: 'See alerts, their snapshots and Reports',
    edit: 'Mark, resolve, reopen and comment on alerts, say you are on one, keep alerts as evidence',
    delete: 'Delete alerts, release alerts kept as evidence',
    configure: 'Change the shifts Reports counts by',
    manage: all('alerts') } },
  { id: 'events', label: 'Events', group: 'Investigation', actions: {
    view: 'See what the AI observed: AI Search and Vehicles',
    manage: all('events') } },
  { id: 'cases', label: 'Cases', group: 'Investigation', actions: {
    view: 'See cases and incident reports',
    create: 'Create cases and AI incident reports',
    edit: 'Edit and close cases',
    delete: 'Delete cases',
    manage: all('cases') } },
  { id: 'watchlist', label: 'Faces & watchlists', group: 'Investigation', actions: {
    view: 'See recognized faces, the face watchlist and the plate watchlist',
    create: 'Add people and plates to the watchlists',
    edit: 'Name, edit and merge people',
    delete: 'Delete people, sightings and plates',
    configure: 'Change face recognition settings',
    manage: all('faces and watchlists') } },
  { id: 'analytics', label: 'Analytics', group: 'Investigation', actions: {
    view: 'See analytics (its AI usage and per-camera table are shown to administrators only)',
    manage: all('analytics') } },
  { id: 'notifications', label: 'Notifications', group: 'System', actions: {
    view: 'See the notification channels',
    configure: 'Change notification channels and send test alerts',
    manage: all('notifications') } },
  { id: 'settings', label: 'Application settings', group: 'System', actions: {
    view: 'See sites and the storage folder',
    create: 'Add sites',
    edit: 'Rename sites',
    delete: 'Delete sites with their data',
    configure: 'Move the storage folder, move one site into another',
    manage: all('application settings') } },
  { id: 'servers', label: 'Site servers', group: 'System', actions: {
    view: 'See the site servers, their installs and their health (Admin Panel → Site servers)',
    create: 'Add a site server, check it and install or update the app on it, and tune a server\'s detector to its processor (Admin Panel → System)',
    delete: 'Remove a site server',
    manage: all('site servers') } },
  { id: 'users', label: 'Users', group: 'Administration', actions: {
    view: 'See user accounts',
    create: 'Create and invite users',
    edit: 'Edit users, their roles and camera access, suspend and reactivate them',
    delete: 'Delete users',
    manage: all('users') + ': also reset passwords and end sessions' } },
  { id: 'roles', label: 'Roles & permissions', group: 'Administration', actions: {
    view: 'See roles and their permissions',
    create: 'Create and duplicate roles',
    edit: 'Rename roles and change their permissions',
    delete: 'Delete roles',
    manage: all('roles') } },
  { id: 'security', label: 'Security & audit', group: 'Administration', actions: {
    view: 'See the Admin Panel dashboard and the security and audit logs',
    configure: 'Change sign-in, password, session and email settings',
    manage: all('security') } }
];

export const ALL_PERMISSIONS = MODULES.flatMap(m => Object.keys(m.actions).map(a => `${m.id}.${a}`));
const KNOWN = new Set(ALL_PERMISSIONS);
// A permission list as stored: known permissions only, each once.
export const cleanPermissions = list => [...new Set((Array.isArray(list) ? list : []).map(String).filter(p => KNOWN.has(p)))];
// Does a set of permissions allow p? "manage" covers its whole module.
export const allows = (set, p) => set.has(p) || set.has(p.split('.')[0] + '.manage');

// The built-in Administrator role: every permission, always. It cannot be edited or deleted (auth.js).
export const ADMIN_ROLE = 'role_admin';
// Roles a new install (or an upgrade from the single-password login) starts with. Only the Administrator is fixed;
// the others are ordinary roles an administrator may change or delete.
export const SEED_ROLES = [
  { id: ADMIN_ROLE, name: 'Administrator', description: 'Full access to everything, including users, roles and security.', system: true, permissions: [] },
  { id: 'role_operator', name: 'Operator', description: 'Watches cameras and works on alerts, cases and watchlists.',
    permissions: ['cameras.view', 'live.view', 'recordings.view', 'ai.view', 'alerts.view', 'alerts.edit', 'events.view', 'cases.view', 'cases.create', 'cases.edit', 'watchlist.view', 'watchlist.create', 'watchlist.edit', 'analytics.view', 'notifications.view'] },
  { id: 'role_viewer', name: 'Viewer', description: 'Watches live video and sees alerts. Changes nothing.',
    permissions: ['live.view', 'recordings.view', 'alerts.view', 'events.view'] }
];
