// Playback: every decided alert of the chosen period (the last 7 days by default) together, newest on top, with its
// video clip. An alert that is resolved or marked Not suspicious or Suspicious moves here from Alerts; the list,
// filters and detail are the Alerts page's (alertList in alerts.js).
import { alertList } from './alerts.js';

export default { title: 'Playback', render: (view, [id]) => alertList(view, id, 'playback') };
