// Geometry of boxes ([x, y, w, h], fractions of a picture, top-left origin), shared by the pages and the server
// (server/analyzer.js imports it, as it does time.js).

// Whether a box's center lies in the region.
export const centerIn = (b, r) => { const x = b[0] + b[2] / 2, y = b[1] + b[3] / 2; return x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3]; };
