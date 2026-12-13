// Playback: every marked alert together, newest on top, with its video clip. An alert marked Not suspicious or
// Suspicious moves here from Alerts; the list, filters and detail are the Alerts page's (alertList in alerts.js).
import { alertList } from './alerts.js';

export default { title: 'Playback', render: (view, [id]) => alertList(view, id, 'playback') };
