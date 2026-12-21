// Default AI alert rules, seeded on first run. Each rule is a plain-language condition: the server decides it by
// itself where a detector can (local), and the vision model judges the others at its looks, which on a site that looks
// on cues are made only when something on the server asks for one (analyzer.js). Users can edit them or add their own.
// RULE_GUIDES holds the detailed visual criteria of each built-in rule (by its key): what counts, what does not,
// and whether the recent history matters. The analyzer adds them to the prompt at run time (ruleGuide), so
// installs seeded with older rules get improvements too, and a user's own prompt wording stays theirs.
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
  r(RULE_GROUPS[1], 'pumps', 'Fuel pump safety', 'Smoking or a flame at the pumps, fuel spills and drive-offs with the nozzle.',
    'At the fuel pumps a person is smoking or holding a lit flame, fuel is spilling or pooling on the ground, or a vehicle drives off with the fuel nozzle still in it.', 'critical'),
  r(RULE_GROUPS[1], 'exit', 'Blocked exit', 'Exits and fire doors blocked or propped open.',
    'An exit door or the way to it is blocked by stock, boxes, pallets, carts or other objects, or a fire exit door is propped open.', 'warning'),
  r(RULE_GROUPS[2], 'crowd', 'Crowding detection', 'Crowd density above a limit.',
    'More than 8 people are in view at the same time.', 'info'),
  r(RULE_GROUPS[2], 'unattended', 'Unattended counter', 'Counter left without staff while customers wait.',
    'A customer is waiting at the counter and no employee is behind the counter.', 'warning'),
  r(RULE_GROUPS[2], 'spill', 'Spill detection', 'Liquid spills and floor hazards.',
    'There is a liquid spill, broken glass or another slip hazard on the floor.', 'warning'),
  r(RULE_GROUPS[3], 'keyword', 'Keyword alert', 'Describe in plain words what to watch for.',
    'A person carrying a gas can away from the pumps.', 'info')
];
// The catalog grows: CATALOG_V is its version, RULES_ADDED the built-in rules added after the first one, by key, with
// the version that added them. db.js gives every existing site the rules added since its database last saw the
// catalog, once, off and with no camera ticked (a new site gets every rule anyway, db.js initSite); a built-in rule
// an operator deleted afterwards is not brought back.
export const CATALOG_V = 2;
export const RULES_ADDED = { pumps: 2, exit: 2 };

// key -> { yes: visual evidence that counts, no: look-alikes that must NOT match, history: the recent frames matter,
//          track: { label, what, match } objects the AI always marks (label, as "what" says) and the server then
//          follows between AI looks (track.js: with the 'pocket' cue too, into the hands that hold them and on to
//          the rule's zones, the register, or out of sight: the cash path); `match` catches the labels models use for them instead (and
//          leaves out the things named after them: a cash register, drawer or box is no bank note); a
//          camera such a rule watches gets the bank note close-up of its cash area (analyzer.js cashCloseUp),
//          needs: 'person' when the rule can only be met with someone in view: the person check (analyzer.js stage
//          1b) may then skip a look at a movement with nobody in it. Fire, a spill or a bag left behind need no one,
//          and neither does an unattended counter (operators write it as "the counter is left with nobody at it"),
//          cues: what the person tracker (people.js, analyzer.js stage 1c) measures that this rule is about, each
//          a look at once when the tracker sees it: 'dwell' (someone in view a long time: loitering, a customer
//          left waiting), 'fall', 'scuffle', 'conceal' (the pose model saw a hand go from reaching out to the
//          waist, a pocket or the chest: people.js arms; or an item the tracker followed in a hand went out of
//          sight there), 'run' (someone holding or just hiding an item moving fast: grab and run), 'pocket' (a
//          hand from the cash rule's zones, the register, or from reaching out at it, to the waist, a pocket or the
//          chest; staff too: suspicious cash movement by employees). Rules of the operator's own get them from their words (analyzer.js cuesIn),
//          people: false when the people in view say nothing about the rule (fire, a spill): the tracker does not
//          run for it,
//          still: true when what the rule marks stays where it is (flames, a spill, a bag left behind, a blocked
//          exit): an alert's clips hold its mark from the look that made it to the camera's next look (track.js
//          marksBetween), not only for that moment.
//          What gets the rule an AI look on a site that looks on cues (settings.analysis.lookMode 'cues': analyzer.js
//          lookKinds), besides its `cues` above:
//          arrive: true: a look when someone comes into view (people.js arrive), for a rule no measured cue covers,
//          vehicle: true: a look when a vehicle arrives and stays (local-rules.js vehicleCue),
//          objects: the detector's labels that ask for a look when one is in view (a knife, a bat),
//          scene: the name of the rule's lines in scene-words.json (scripts/clip-words.mjs): the server's picture
//          model compares parts of the camera's picture with them, and a part that looks like one asks for a look,
//          atRest: true: the still picture after a movement is looked at, when it has changed since the last one
//          the AI saw (a spill, a blocked door, a bag left, a customer left waiting: things that are there once
//          the movement is over). A rule of the operator's own (no guide) has arrive (vehicle instead when it is
//          about vehicles) and atRest.
//          local: { by, asks, rest }: what of the rule the server decides by itself there, with no AI call
//          (local-rules.js): by 'count' (a number of people in view), 'presence' (a person in a zone marked for the
//          rule on the camera, staff apart), 'unattended' (a customer waiting, nobody in the camera's staff area),
//          'empty' (nobody in the rule's zone for its time: unattended's second form, `or`),
//          'left' (a bag standing alone) or 'fall' (the person tracker's fall cue); asks: that situation in plain
//          words, for the reading of the rule's own text, which says whether the rule is all that, partly that or
//          not that at all, and gives its number (analyzer.js readRuleText local, localOf): only a rule whose words
//          are that situation is decided on the server; rest: true when the detector can never cover all of the
//          rule (a package it does not know, a fight), so the AI always judges the rule too; or: { by, asks, yes,
//          no }: a second situation operators write the same rule as (an unattended counter is "a customer waits and
//          no employee is there" for one and "nobody has been in the marked zone for 5 minutes" for another): the
//          reading says which of the two the rule's words are (local.which), the server decides that one ('empty':
//          the rule's zone with no person in it for the rule's time), and the AI, where it still judges the rule, is
//          given that situation's yes and no instead of the guide's (analyzer.js formOf) }
export const RULE_GUIDES = {
  shoplift: {
    yes: 'a store item you can see, in a hand, going into a pocket, waistband, sleeve, jacket, bag, backpack or stroller instead of a basket or cart, and the hand coming away without it; an item being pushed under clothing; tags or packaging being removed; a person passing the exit or doors with goods in hand or a full bag while not having been at the register',
    no: 'an item that is simply no longer seen in a hand (out of view, turned away, blurred, put down, put back, or brought to the counter to pay): its going into clothing or a bag must itself be seen, in this frame or the motion strip, and a hand at the waist or a pocket afterwards is not that; an item still held in a hand next to, over or in front of an open bag, a pocket or the body, or a hand lowering toward a bag while it still holds the item: a customer carrying an item openly, often on the way to the counter to pay; putting items into a store basket, cart or shopping bag at or after the register; staff at work: stocking shelves, handling goods, or a person behind the counter or register, or one the server names as staff (recognized by face, or in the staff area the operator marked); a customer simply holding, reading or comparing a product, or holding one at their side or behind their back; people with their own bags who are not handling merchandise; hands in or near the person\'s own pockets or waist with no store item seen going there; a hood, dark or bulky clothing; walking fast, running, or walking without a basket or cart; a cart or bags left standing in an aisle',
    history: true,
    needs: 'person',
    cues: ['conceal', 'run']
  },
  grazing: {
    yes: 'a product package opened, torn or unsealed in the aisle; a person eating food or drinking from a store bottle or can away from the register and seating area',
    no: 'a person eating or drinking in a seating area or after paying (receipt, bag, at the exit); staff on a break; a person holding a closed product',
    history: true,
    needs: 'person',
    scene: 'grazing',
    atRest: true
  },
  cash: {
    yes: 'banknotes seen going from the drawer, the counter or a hand into a pocket, clothing, a personal bag or another hiding place instead of a customer\'s hand or the drawer; cash a customer just paid being put aside or pocketed instead of into the drawer; cash taken out of the drawer and carried away from the register while no sale is happening',
    no: 'a normal sale with a customer at the counter paying or receiving change; an employee holding, counting, sorting or straightening banknotes at the open drawer or on the counter, at any time of day, when the cash is not seen going anywhere but the drawer, the counter or a customer (counting the till, making change, preparing a cash drop); a closed drawer; an employee merely standing at the register, or with a hand near or in an open drawer, with no banknotes seen leaving it; an employee putting cash into the drawer; no customer in the picture, which by itself proves nothing: many counter cameras do not show the customer side',
    history: true,
    needs: 'person',
    cues: ['pocket'],
    track: { label: 'cash', what: 'every visible piece of cash: US dollar bills (green-grey paper banknotes) single or in a stack, roll or fan, in a hand, a drawer, on the counter or going into a pocket or bag', match: /\b(cash|money|bills?|bank ?notes?|dollars?|currency)\b(?![ -]*(register|drawer|box|tray|till|machine|terminal|counter|desk)\b)/ }
  },
  intrusion: {
    yes: 'a person climbing a fence, wall or gate, entering through a window, forcing, prying or kicking a door or lock, or inside an area the operator notes say is restricted or closed; at night or in a closed store any person inside counts; the same person standing or pacing in the same spot across the recent frames, or for minutes by the server\'s measured times, without shopping, working, fueling or waiting in line',
    no: 'staff in uniform doing normal work; customers shopping or walking through during open hours; a person passing by in a single frame; people waiting in line; a driver at a fuel pump or by their own car',
    history: true,
    needs: 'person',
    cues: ['dwell'],
    arrive: true,
    local: { by: 'presence', asks: 'a person being inside the rule\'s marked zone, whoever they are and whatever they do there' }
  },
  behavior: {
    yes: 'a person lying or sitting on the floor in an unnatural posture, collapsed or just falling; people punching, kicking, shoving, grabbing or wrestling each other; a person attacking or threatening another',
    no: 'a person kneeling or crouching to reach a low shelf, tie a shoe or stock goods; children playing; people hugging, greeting or standing close; someone sitting on a chair or bench',
    history: false,
    needs: 'person',
    cues: ['fall', 'scuffle'],
    local: { by: 'fall', rest: true, asks: 'a person who has fallen down or lies on the ground' }
  },
  weapon: {
    yes: 'a clearly visible handgun, rifle or shotgun; a knife, machete or blade held in a hand or pointed at someone; a bat, crowbar or club raised in a threatening way',
    no: 'phones, wallets, keys, umbrellas, tools used normally, price guns, scanners, card terminals or a dark object you cannot identify; a box cutter used by staff to open boxes; knives on display or in packaging; toys clearly sold as toys',
    history: false,
    needs: 'person',
    arrive: true,
    objects: ['knife', 'baseball bat'],
    scene: 'weapon'
  },
  fire: {
    yes: 'open flames, a burning object, glowing embers, or grey/black smoke rising or filling part of the room or sky',
    no: 'sunlight, reflections, red or orange lights, signs or clothing; steam from food, coffee or a vent; cigarette smoke from one person; vehicle exhaust; fog, dust, haze or image noise; flames inside a gas stove or grill that is in normal use',
    history: false,
    people: false,
    still: true,
    scene: 'fire',
    atRest: true
  },
  abandoned: {
    yes: 'a bag, backpack, suitcase or package on the floor, a seat or a counter with no person within about 2 m and no one paying attention to it, still there in the recent frames while its owner is gone',
    no: 'merchandise or boxes on shelves or pallets; a bag right next to its owner or a person in a seat or line; shopping carts; store fixtures; trash bins',
    history: true,
    still: true,
    atRest: true,
    local: { by: 'left', rest: true, asks: 'a bag, a backpack or a suitcase standing with no person near it (seconds: how long it must stand alone, when the rule says)' }
  },
  pumps: {
    yes: 'a person at a fuel pump or a vehicle being fueled with a lit cigarette, a lighter or match flame, or another open flame; fuel spraying, dripping or pooling on the ground at a pump or under a vehicle (a wet, shiny patch, often with a rainbow sheen, spreading from the nozzle, the hose or the tank); a fuel hose pulled off, torn or stretched taut; a vehicle driving away with the nozzle still in its tank',
    no: 'a person holding a phone, a card, a receipt or keys at the pump; vehicle exhaust, steam or breath in cold air; rain puddles, ground wet after rain or washing, and old stains or oil marks that look the same in the recent frames; a nozzle hung back in its holder; staff refilling, cleaning or servicing a pump; a driver standing by their own car while it is fueled',
    history: true,
    people: false,
    vehicle: true,
    scene: 'pumps',
    atRest: true
  },
  exit: {
    yes: 'an exit or emergency door, or the walkway right in front of it, blocked or narrowed by boxes, stock, pallets, carts, a mop bucket, trash or a display, so that a person could not walk straight through; an emergency exit door propped or wedged open, or held open with an object, and still so in the recent frames',
    no: 'a person walking through or standing for a moment in the doorway; a cart, a hand truck or a delivery passing through; a door opened by people coming in or going out; a closed door; goods stacked beside the exit that leave the way free; a door that the operator notes say stands open in opening hours',
    history: true,
    people: false,
    still: true,
    scene: 'exit',
    atRest: true
  },
  crowd: {
    yes: 'count every visible person, including partly hidden people; the condition is met only when the count is above the limit in the rule',
    no: 'mannequins, posters, people in pictures or on screens, reflections in glass or mirrors',
    history: false,
    needs: 'person',
    arrive: true,
    local: { by: 'count', asks: 'a number of people in view at the same time (number: the smallest count of people at which the rule alerts: 9 for "more than 8", 8 for "8 or more")' }
  },
  unattended: {
    yes: 'one or more customers standing at the counter or register facing it and waiting, while no employee is behind the counter or at the register',
    no: 'an employee is behind or beside the counter, even if bent down or partly hidden; no customer is waiting; a customer is just walking past the counter',
    history: false,
    cues: ['dwell'],
    atRest: true,
    local: { by: 'unattended', asks: 'a customer waiting while no employee is at the counter (seconds: how long the customer must have waited, when the rule says)',
      or: { by: 'empty', asks: 'the marked zone, the counter or the register area left with no person in it, staff or customer, whether or not anyone is waiting (seconds: how long it must have had nobody in it, when the rule says)',
        yes: 'the marked zone or the counter area with no person in it at all', no: 'any person in the zone or at the counter, standing, sitting, bent down or partly hidden, staff or customer: someone there means it is attended' } }
  },
  spill: {
    yes: 'a puddle or pool of liquid on the floor (shiny, wet patch with an edge), broken glass or bottle shards, spilled food or product loose on the floor of a walkway',
    no: 'normal floor gloss, light reflections or polished tiles; floor markings, mats, shadows; a mop bucket with a wet-floor sign already in place; boxes, crates, stock, pallets, carts, displays or other goods standing on the floor, and general clutter (unless the rule\'s own words ask for it)',
    history: false,
    people: false,
    still: true,
    scene: 'spill',
    atRest: true
  }
};

export const ruleGuide = rule => RULE_GUIDES[rule?.key] || null;
// What a rule's marks follow between AI looks (track.js), or null.
export const trackOf = rule => ruleGuide(rule)?.track || null;
