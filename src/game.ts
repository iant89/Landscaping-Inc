import * as THREE from 'three';
import { DEFAULT_KEYMAP, DistanceCuller, batchStatic, Engine, FollowCamera, Input, Mover, Particles, Popups, Squash, TouchStick, clamp, lerpAngle, poseBody } from '../engine/src';
import {
  BURN, CAN_FRACTION, CAN_POUR_TIME, CELL, CROSS_MID, DAY_END, DAY_START, FUEL_PRICE, GH, GW, HELPER_COST, HELPER_NAMES,
  HELPER_WAGE, K_BED, K_LAWN, LOAD_TIME, MAX_STRIKES, MAX_X, MAX_Z, MIN_X, MIN_Z, PUMP, PUMP_R, RAMP_ANGLE, RAMP_MOUTH_R, RIG_RANGE, RIG_SPEED,
  SEC_PER_HOUR, STREETS, TOW_FEE, TOOL_BURN, UPGRADES, UpKey, WEEKDAYS, WEEKDAYS_LONG, YARD_ROAD_MAX, cellX, cellZ,
  fmtHour, streetAt, streetZ,
} from './config';
import { ClippingSave, Clippings, Flowers, Grass, Leaf, Leaves } from './lawn';
import { CREW_COLORS, MowerModel, RIVAL_COLORS, animateMower, buildMower } from './mower';
import { WalkerModel, animateWalker, buildWalker } from './avatar';
import { TOOLS, ToolId, ToolModel, buildFuelArrow, buildTool, toolDef } from './equipment';
import { RigModel, buildTrailer, buildTruck } from './rig';
import { DialogOption, Difficulty, Hud, JobLine, ScheduleCell, ScheduleData } from './hud';
import { Npc, leaveLot, mowPlan, routeTo } from './npc';
import { Sfx } from './sfx';
import { Rain, WEATHER, Weather, rollWeather } from './weather';
import { Hedge, Lot, World, buildWorld, unlockStreet } from './world';

type Phase = 'title' | 'play' | 'dialog' | 'paused' | 'schedule' | 'evening' | 'tow';
type Status = 'prospect' | 'declined' | 'job' | 'client' | 'rival';
interface Services { sweep: boolean; edge: boolean; hedge: boolean }
interface Offer { price: number; days: number[]; services: Services }

interface LotState {
  status: Status;
  /** Hour today's visit must be finished by. */
  deadline: number;
  /** Agreed price per visit. */
  pay: number;
  /** Booked weekdays (0 = Monday). */
  days: number[];
  services: Services;
  doneToday: boolean;
  /** 0..1: how hard this owner is to win over. */
  grumpy: number;
  strikes: number;
  /** Visits done in a row since the last strike; two of them wipe a strike. */
  good: number;
  rivalDays: number;
  /** Grass height; overgrown yards can exceed the mower's safe deck height. */
  level: number;
  /** This yard grows unusually thick grass: a premium, weed-eater-only job when fully grown. */
  overgrown: boolean;
  flowers: number;
  gnome: boolean;
  cut: number;
  edgeCut: number;
  /** Today's offer, so knocking twice shows the same terms. */
  offer: Offer | null;
  /** How many times they've turned you down today; 3 and they're done. */
  tries: number;
  /** Times you've talked about money today (used for the grumpier line). */
  asked: number;
  /** You waived the first visit to soften them up. */
  sweetened: boolean;
  /** Crew member working this lot today, or -1. */
  crew: number;
}

interface Crew { npc: Npc; name: string; lot: number }
interface Gnome { obj: THREE.Object3D; hx: number; hz: number; x: number; z: number; vx: number; vz: number; spin: number; tip: number; knocked: boolean; lot: number }

interface SaveFile {
  v: 4; money: number; rep: number; day: number; fuel: number; up: Record<UpKey, number>;
  crew: number; streets: number; forecast: Weather[]; week: Record<string, 'done' | 'missed'>;
  hedges: number[];
  /** Persistent loose clippings scattered around the yards. */
  clippings?: ClippingSave[];
  difficulty?: Difficulty;
  /** fuel left in the spare can (fraction of a full tank), and whether the blades are engaged. */
  can: number;
  /** The rig's parking spot, what's strapped to the trailer, and the tool in hand. */
  rigHome: { x: number; z: number; yaw: number };
  mowerLoaded: boolean;
  tool: ToolId | null;
  toolFuel: number;
  /** True once the opening tutorial has been finished (or skipped). */
  tutDone: boolean;
  lots: (Pick<LotState, 'status' | 'grumpy' | 'pay' | 'days' | 'services' | 'strikes' | 'good' | 'rivalDays' | 'level' | 'overgrown'> & { cutCells?: number[] })[];
}
const SAVE_KEY = 'li_save_v4';
const RIVAL = 'Green Giant Lawns';
const RIVAL_HOME = { x: CROSS_MID + 1.8, z: 14 };
/** Where the truck and trailer start each morning: on the road, just east of the pump. */
const RIG_HOME = { x: PUMP.x + 5.6, z: PUMP.z, yaw: -Math.PI / 2 };

const NO_THANKS = [
  '"We\'re fine, thanks. My nephew does it."', '"Not today, sweetie."', '"I\'ll think about it." *door closes*',
  '"Is this a timeshare thing? No."', '"We like it wild. For the bees."', '"Maybe tomorrow, I\'m on a call."',
];

/** The guided tour shown at the start of a new game. `done` fires when the player does the thing. */
const TUTORIAL_STEPS: { icon: string; title: string; body: string; keys: string; done?: string }[] = [
  {
    icon: '🚜', title: 'Welcome to Landscaping Inc.',
    body: 'You have a mower, a truck, a trailer and $30. Drive up to a front door marked <b>!</b> and knock — the owner will tell you what they want and you pitch a price.',
    keys: 'WASD / arrows drive · Shift full throttle', done: 'drive',
  },
  {
    icon: '🌱', title: 'Mowing pays the bills',
    body: 'Drive over every bit of lawn in a job to finish it. The grass bar in the bottom left shows how much is left. Cutting costs fuel, so watch the gauge.',
    keys: 'B switches the blades · E hops off', done: 'blades',
  },
  {
    icon: '🚶', title: 'Walk to save fuel',
    body: 'Park up and press <b>E</b> to walk. A parked mower barely sips fuel, and you can knock on doors on foot. Press <b>E</b> next to it to climb back on.',
    keys: 'E in and out of anything', done: 'walk',
  },
  {
    icon: '🧰', title: 'The trailer has the gear',
    body: 'Walk to the trailer and press <b>T</b> to take a weed eater, hedge trimmer, leaf blower or rake. Stand near the work and <b>hold F</b> to run it — blow away leaves and clippings, or rake up mower piles.',
    keys: 'T takes a tool · hold F to use it', done: 'tool',
  },
  {
    icon: '🚚', title: 'Move the whole yard',
    body: 'To move the whole yard, back the trailer up and <b>drive the mower up the ramps</b>. It straps itself down and you end up in the truck — drive off and it rides along behind you.',
    keys: 'Drive up the ramps · L shuts it off and winches it', done: 'load',
  },
  {
    icon: '⛽', title: 'Never get stranded',
    body: 'Spare fuel is secured on the trailer. If you run low, press <b>G</b> to use it — and if it runs empty too, an arrow points you to the nearest pump.',
    keys: 'G pours the can · C for the schedule',
  },
];

const freshUp = (): Record<UpKey, number> => ({ deck: 0, engine: 0, tank: 0, bagger: 0, tires: 0 });
const noServices = (): Services => ({ sweep: false, edge: false, hedge: false });
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const dayList = (days: number[]) => days.map((d) => WEEKDAYS[d]).join(' & ');

export class Game {
  engine: Engine;
  world: World;
  grass: Grass;
  flowers: Flowers;
  leaves: Leaves;
  clippings: Clippings;
  model: MowerModel;
  mover = new Mover({ radius: 0.8, maxSpeed: 5.4, accel: 10, decel: 7, turnRate: 10 });
  squash = new Squash({ stiffness: 150, damping: 10 });
  cam: FollowCamera;
  private cameraView: 'far' | 'close' | 'first' = 'far';
  controls: Input;
  sfx = new Sfx();
  popups: Popups;
  hud: Hud;
  clips: Particles;
  sparks: Particles;
  smoke: Particles;
  rain: Rain;
  markers: THREE.Sprite[] = [];
  private markerTex: Record<string, THREE.Texture> = {};

  // --- vehicles and on foot
  walker: WalkerModel;
  /** The player's own mover when riding the rig or the mower (or, in legacy terms, driving). */
  feet = new Mover({ radius: 0.42, maxSpeed: 3.9, accel: 14, decel: 11, turnRate: 12 });
  /** Which vehicle you're driving, or null when you're on your feet. */
  mounted: 'mower' | 'rig' | null = 'mower';
  /** Kept as a convenience alias so the HUD/telemetry reads naturally. */
  get riding() { return this.mounted !== null; }
  rigMover = new Mover({ radius: 1.5, maxSpeed: RIG_SPEED, accel: 7, decel: 5.2, turnRate: 5.5 });
  /** Where the truck and trailer are parked (a point on the ground the rig sits at). */
  rigHome = { x: 0, z: 0, yaw: 0 };
  /** The trailer swings behind the truck: it lags the hitch point. */
  trailer = { x: 0, z: 0, yaw: 0, vx: 0, vz: 0 };
  truck: RigModel;
  trailerModel: RigModel;
  /** The tools hanging on the trailer rack, one per TOOLS entry. */
  rackTools: THREE.Group[] = [];
  /** True while the mower is strapped to the trailer. */
  mowerLoaded = true;
  /** > 0 while the winch is dragging the mower on or off. */
  loading = 0;
  /** True when the load in progress is you driving the mower up the ramps (not the winch). */
  driveOn = false;
  /** Seconds the mower has been sitting in the ramp mouth. */
  private rampT = 0;
  /** The tool you have in your hands on foot, or null. */
  tool: ToolId | null = null;
  toolModel: ToolModel | null = null;
  /** Fuel in the hand tools' little tank. */
  toolFuel = 0;
  /** Set while a tool is actually working (blade spinning / fan blowing). */
  toolActive = false;
  fuelArrow = new THREE.Group();
  /** 'load' or 'unload' while the winch runs. */
  loadKind: 'load' | 'unload' = 'load';
  private toolT = 0;
  /** Timer for the little exhaust puff at the tool. */
  private puffT2 = 0;
  /** Tutorial progress: which card is showing. */
  tutorialStep = 0;
  /** Set when you first start: shows the guided tour of the basics. */
  tutorialOn = false;
  /** Set once the tour is finished or skipped, so it never shows twice. */
  tutorialDone = false;
  private tutT = 0;
  /** Where the mower is parked, so you can climb back on. */
  mowerPark = { x: 0, z: 0, yaw: 0 };
  /** Fuel left in the spare can, in the same units as the tank. */
  canFuel = 0;
  /** > 0 while pouring the can into the tank. */
  pouring = 0;
  /** Blades are engaged: cutting grass costs extra fuel, disengaged saves it. */
  blades = true;
  private walkHinted = false;
  private trailerHinted = false;
  private bladeHinted = false;
  private walkT = 0;
  private deckT = 0;
  private clippingT = 0;
  private difficulty: Difficulty = 'easy';
  private puffT = 0;
  private cloudT = 0;
  private clouds: THREE.Sprite[] = [];
  /** Hides static scenery and lawn chunks once they're past the fog, where they can't be seen. */
  private culler!: DistanceCuller;
  /** Frames since the sun's shadow map was last redrawn. */
  private shadowAge = 0;
  private canHinted = false;
  gnomes: Gnome[] = [];
  /** One instanced mesh per gnome part; every gnome is an instance, so they all draw in a few calls. */
  private gnomeParts: { mesh: THREE.InstancedMesh; local: THREE.Matrix4 }[] = [];
  crew: Crew[] = [];
  rival: { npc: Npc; target: number; active: boolean };

  phase: Phase = 'title';
  money = 0;
  rep = 3;
  day = 1;
  hour = DAY_START;
  fuel = 100;
  up = freshUp();
  lots: LotState[] = [];
  forecast: Weather[] = [];
  week: Record<string, 'done' | 'missed'> = {};
  earnedToday = 0;
  mownToday = 0;
  /** Leaves blown away by hand today (shown as feedback so the blower feels like it's doing work). */
  blownToday = 0;
  notes: string[] = [];
  yesterday: Weather = 'sunny';

  curLot = -1;
  private knockLock = -1;
  private bumpCd = 0;
  private npcBumpCd = 0;
  private chopT = 0;
  private leafT = 0;
  private glugT = 0;
  private texT = 0;
  private hudT = 0;
  private mapT = 0;
  private checkT = 0;
  private towT = 0;
  private menuT = 0;
  private windT = 0;
  private wx = { rain: 0, cloud: 0, wind: 1 };
  private refueling = false;
  private fuelWarned = false;
  private pumpHinted = false;
  private boost = false;
  private touchDriveKeys = new Set<'left' | 'right' | 'forward' | 'reverse'>();
  private touchToolHeld = false;
  private tmp = new THREE.Vector3();

  get weekday() { return (this.day - 1) % 7; }
  get weekNo() { return Math.floor((this.day - 1) / 7) + 1; }
  get today(): Weather { return this.forecast[0] ?? 'sunny'; }
  get deckR() { return 0.95 * (1 + 0.18 * this.up.deck); }
  get speedMax() { return 5.4 * (1 + 0.12 * this.up.engine); }
  get fuelMax() { return 100 * (1 + 0.35 * this.up.tank); }
  get vacR() { return 1.1 * (1 + 0.3 * this.up.bagger); }
  get regulars() { return this.lots.filter((l) => l.status === 'client').length; }

  constructor(container: HTMLElement) {
    this.engine = new Engine(container, {
      update: this.frame,
      adaptive: () => this.phase === 'play',
      onBlur: () => { this.controls.clear(); if (this.phase === 'play') this.pause(); },
      fov: 50, near: 0.1, far: 200,
      shadows: true,
    });
    this.world = buildWorld(7);
    this.clouds = this.world.clouds;
    if (this.engine.isTouch) this.world.sun.shadow.mapSize.set(1024, 1024);
    this.engine.scene = this.world.scene;
    this.grass = new Grass(this.world, this.engine.isTouch ? 3 : 5);
    this.flowers = new Flowers(this.world);
    this.leaves = new Leaves(this.world);
    this.clippings = new Clippings(this.world);
    // Everything in the scene so far is static world scenery plus the per-lot lawn meshes. Anything
    // whose nearest point is past the fog's far end is drawn as pure fog colour, so skip it.
    this.culler = new DistanceCuller((this.world.scene.fog as THREE.Fog).far);
    this.culler.addTree(this.world.scene, (o) => o === this.world.sky);
    this.clips = this.engine.addParticles(1200, false);
    this.sparks = this.engine.addParticles(700, true);
    this.smoke = this.engine.addParticles(400, false);
    this.rain = new Rain(this.world.scene);
    this.model = buildMower();
    this.world.scene.add(this.model.root);
    this.walker = buildWalker();
    this.walker.root.visible = false;
    this.world.scene.add(this.walker.root);
    this.truck = buildTruck();
    this.trailerModel = buildTrailer();
    // the three hand tools hang on the trailer's rack until you take one
    this.trailerModel.toolSlots.forEach((slot, i) => {
      const t = buildTool(TOOLS[i].id);
      t.root.scale.setScalar(0.72);
      t.root.rotation.set(-1.15, 0, 0);
      t.root.position.set(0, -0.18, 0.05);
      slot.add(t.root);
      this.rackTools.push(t.root);
    });
    this.world.scene.add(this.truck.root, this.trailerModel.root);
    this.fuelArrow = buildFuelArrow();
    this.fuelArrow.visible = false;
    this.fuelArrow.renderOrder = 40;
    this.world.scene.add(this.fuelArrow);
    this.parkRigAt(RIG_HOME.x, RIG_HOME.z, RIG_HOME.yaw);
    this.cam = new FollowCamera(this.engine.camera, { offset: new THREE.Vector3(0, 4.6, 8.2), lookAhead: 2.5, boostFov: 6, headingRate: 3.5, headingMinSpeed: 0.8 }, this.engine.syncProjection);
    this.controls = new Input({ keymap: { ...DEFAULT_KEYMAP, KeyF: 'tool' }, capture: () => this.phase === 'play', onKey: this.onKey });
    new TouchStick(container, this.controls);
    this.setupOrbit();
    this.popups = new Popups(container);
    this.hud = new Hud(
      container, this.engine.isTouch, (b) => this.controls.setBoost(b), () => this.pause(), () => this.toggleSchedule(),
      (key, down) => {
        if (down) { this.sfx.unlock(); this.touchDriveKeys.add(key); }
        else this.touchDriveKeys.delete(key);
      },
      (key, down) => {
        if (down) this.sfx.unlock();
        if (key === 'tool') { this.touchToolHeld = down; return; }
        if (!down) return;
        if (key === 'mount') this.mounted !== null ? this.dismount() : this.mount();
        else this.openTrailer();
      },
    );
    container.addEventListener('pointerdown', () => this.sfx.unlock());
    this.rival = { npc: new Npc(this.world.scene, RIVAL_COLORS, RIVAL_HOME.x, RIVAL_HOME.z), target: -1, active: false };
    this.rival.npc.mover.o.maxSpeed = 3.8;
    this.buildMarkers();
    this.buildGnomes();
    this.lots = this.freshLots();
    this.forecast = [rollWeather(null), rollWeather(null), rollWeather(null), rollWeather(null)];
    this.leaves.scatter(this.world, () => 20);
    this.placeAtPump();
    this.showTitle();
    this.engine.start();
  }

  private freshLot(): LotState {
    const overgrown = Math.random() < 0.14;
    return {
      status: 'prospect', deadline: DAY_END, pay: 0, days: [], services: noServices(), doneToday: false,
      grumpy: Math.random() * 0.6, strikes: 0, good: 0, rivalDays: 0,
      level: overgrown ? 1.25 + Math.random() * 0.35 : 0.7 + Math.random() * 0.3, overgrown,
      flowers: 0, gnome: false, cut: 0, edgeCut: 0, offer: null, tries: 0, asked: 0, sweetened: false, crew: -1,
    };
  }

  private freshLots() {
    const lots = this.world.lots.map(() => this.freshLot());
    // Keep a special overgrown job available on the starter street in every new business.
    if (!lots.slice(0, 8).some((lot) => lot.overgrown)) {
      const i = Math.floor(Math.random() * 8);
      lots[i].overgrown = true;
      lots[i].level = 1.25 + Math.random() * 0.35;
    }
    return lots;
  }

  private isDue(st: LotState) { return st.status === 'job' || (st.status === 'client' && st.days.includes(this.weekday)); }
  private isActive(st: LotState) { return this.isDue(st) && !st.doneToday; }
  private open(lot: Lot) { return this.world.streets[lot.street].unlocked; }

  // ================================================================ flow
  private showTitle() {
    this.phase = 'title';
    this.hud.setPlaying(false);
    this.sfx.rain(0);
    const saved = this.readSave();
    this.difficulty = saved?.difficulty ?? 'easy';
    this.hud.title(!!saved, () => this.newGame(), () => this.continueGame(), this.difficulty, (value) => { this.difficulty = value; });
  }

  private newGame() {
    this.sfx.unlock();
    this.money = 30; this.rep = 3; this.day = 1; this.up = freshUp(); this.fuel = this.fuelMax;
    this.canFuel = this.fuelMax * CAN_FRACTION;
    this.tool = null;
    this.toolFuel = this.toolFuelMax;
    this.blades = true;
    this.lots = this.freshLots();
    this.clippings.clearAll();
    this.week = {};
    this.forecast = ['sunny', rollWeather('sunny'), rollWeather(null), rollWeather(null)];
    this.yesterday = 'sunny';
    this.setCrew(0);
    this.setStreets(1);
    for (const h of this.world.hedges) { h.shaggy = true; h.regrow = 0; }
    this.tutorialDone = false;
    this.parkRigAt(RIG_HOME.x, RIG_HOME.z, RIG_HOME.yaw);
    this.mowerLoaded = false;
    this.mowerPark = { x: this.mover.x, z: this.mover.z, yaw: this.mover.yaw };
    this.startDay();
    this.beginTutorial();
  }

  /** Kick off the guided tour: the game keeps running behind it, so you can learn by doing. */
  private beginTutorial() {
    this.tutorialOn = true;
    this.tutorialStep = -1;
    this.tutT = 0;
    this.hud.close();
    this.phase = 'play';
    this.engine.resetClock();
    this.showTutorial(0);
  }

  private continueGame() {
    const s = this.readSave();
    if (!s) return this.newGame();
    this.sfx.unlock();
    this.money = s.money; this.rep = s.rep; this.day = s.day; this.up = { ...freshUp(), ...s.up };
    this.fuel = Math.min(this.fuelMax, s.fuel);
    this.canFuel = s.can === undefined ? this.fuelMax * CAN_FRACTION : s.can * this.fuelMax;
    const freshLots = this.freshLots();
    this.lots = this.world.lots.map((_, i) => ({ ...freshLots[i], ...(s.lots[i] ?? {}) }));
    s.lots.forEach((saved, i) => {
      if (this.difficulty !== 'easy' || saved.status !== 'job') return;
      for (const c of saved.cutCells ?? []) {
        const kind = this.grass.cutCell(c, (Math.floor(cellX(c)) & 1) === 0);
        if (kind === 'lawn') this.lots[i].cut++;
        else if (kind === 'edge') this.lots[i].edgeCut++;
      }
    });
    this.clippings.restore(s.clippings ?? []);
    this.forecast = [...s.forecast, 'sunny', 'cloudy', 'sunny', 'sunny'].slice(0, 4) as Weather[];
    this.week = s.week ?? {};
    this.world.hedges.forEach((h, i) => { h.regrow = s.hedges[i] ?? 0; h.shaggy = h.regrow <= 0; });
    this.setCrew(s.crew);
    this.setStreets(s.streets);
    this.parkRigAt(s.rigHome.x, s.rigHome.z, s.rigHome.yaw);
    this.mowerLoaded = s.mowerLoaded;
    this.toolFuel = s.toolFuel;
    this.tutorialDone = s.tutDone;
    this.startDay();
    if (!s.mowerLoaded) this.mowerPark = { x: this.trailer.x - Math.sin(this.trailer.yaw) * 2.6, z: this.trailer.z - Math.cos(this.trailer.yaw) * 2.6, yaw: this.trailer.yaw };
    if (s.tool) this.pickTool(s.tool, true);
  }

  private setCrew(n: number) {
    while (this.crew.length > n) this.world.scene.remove(this.crew.pop()!.npc.model.root);
    while (this.crew.length < n) {
      const i = this.crew.length;
      this.crew.push({ npc: new Npc(this.world.scene, CREW_COLORS, i * 3, 1.6), name: HELPER_NAMES[i], lot: -1 });
    }
  }

  private setStreets(n: number) {
    this.world.streets.forEach((s, i) => { if (i < n && !s.unlocked) unlockStreet(this.world, s); });
  }

  private startDay() {
    if (this.weekday === 0) this.week = {};
    this.hour = DAY_START;
    for (const lot of this.world.lots) {
      const st = this.lots[lot.id];
      if (!(this.difficulty === 'easy' && st.status === 'job')) this.grass.growLot(lot, st.level);
    }
    this.flowers.restoreAll();
    const windy = this.yesterday === 'windy';
    this.leaves.scatter(this.world, (lot) => {
      const st = this.lots[lot.id];
      return Math.round((st.status === 'rival' ? 4 : 10 + Math.random() * 12) * (windy ? 1.8 : 1));
    });
    for (const h of this.world.hedges) h.tufts.visible = h.shaggy;
    this.resetGnomes();
    let booked = 0;
    this.lots.forEach((st) => {
      const continuingEasyTrial = this.difficulty === 'easy' && st.status === 'job';
      if (st.status === 'declined' || (st.status === 'job' && !continuingEasyTrial)) st.status = 'prospect';
      st.doneToday = false; st.flowers = 0; st.gnome = false;
      if (!continuingEasyTrial) { st.cut = 0; st.edgeCut = 0; st.offer = null; }
      st.crew = -1; st.tries = 0; st.asked = 0; st.sweetened = false;
      st.deadline = DAY_END;
      if (this.isDue(st)) booked++;
    });
    this.earnedToday = 0; this.mownToday = 0; this.blownToday = 0; this.notes = [];
    if (this.mowerLoaded) {
      // the mower is still strapped on from yesterday: the morning starts in the truck at the yard
      this.parkRigAt(this.rigHome.x, this.rigHome.z, this.rigHome.yaw);
      this.mounted = 'rig';
      this.blades = false;
      this.pouring = 0;
    } else {
      this.placeAtPump();
      this.parkRigAt(this.rigHome.x, this.rigHome.z, this.rigHome.yaw);
    }
    this.squash.reset();
    this.cam.snap(this.active.x, this.active.z, this.active.yaw);
    this.crew.forEach((c, i) => { c.lot = -1; c.npc.place(i * 3, 1.6); });
    this.rival.npc.place(RIVAL_HOME.x, RIVAL_HOME.z);
    this.rival.target = -1;
    this.rival.active = this.day >= 3;
    this.hud.close();
    this.hud.setPlaying(true);
    this.phase = 'play';
    this.engine.resetClock();
    this.sfx.morning();
    const w = WEATHER[this.today];
    this.hud.toast(`${w.icon} ${WEEKDAYS_LONG[this.weekday]}, week ${this.weekNo} · ${booked ? `${booked} lawn${booked > 1 ? 's' : ''} booked today` : 'nothing booked yet'}`, 'big');
    if (this.today === 'rain') setTimeout(() => this.hud.toast('🌧️ Rain today: the grass is slippery, take corners easy', 'info', 3400), 3600);
    if (this.today === 'windy') setTimeout(() => this.hud.toast('💨 Windy: leaves will keep blowing onto driveways', 'info', 3400), 3600);
    this.sendRival();
    this.save();
    this.pushHud();
  }

  private endDay() {
    this.phase = 'evening';
    this.hud.setPlaying(false);
    this.sfx.drone(0, 0);
    this.sfx.rain(0);
    this.sfx.evening();
    for (const c of this.crew) { c.npc.stop(); c.lot = -1; }
    this.rival.npc.stop();
    const wd = this.weekday;
    // missed bookings are strikes
    this.lots.forEach((st, i) => {
      if (this.difficulty === 'easy' || st.status !== 'client' || !st.days.includes(wd) || st.doneToday) return;
      const lot = this.world.lots[i];
      st.strikes++;
      st.good = 0;
      this.week[`${wd}:${i}`] = 'missed';
      this.rep = clamp(this.rep - 0.25, 0, 5);
      if (st.strikes >= MAX_STRIKES) {
        const poached = this.rival.active && Math.random() < 0.6;
        st.status = poached ? 'rival' : 'prospect';
        st.rivalDays = poached ? 7 : 0;
        st.grumpy = Math.min(1, st.grumpy + 0.4);
        st.days = [];
        this.notes.push(`💔 ${cap(lot.owner)} (#${lot.number}) cancelled after ${MAX_STRIKES} missed visits${poached ? ` and signed with ${RIVAL}` : ''}.`);
      } else this.notes.push(`⚠️ Missed #${lot.number} ${cap(lot.owner)}: strike ${st.strikes} of ${MAX_STRIKES}.`);
    });
    // crew wages
    if (this.crew.length) {
      const wages = this.crew.length * HELPER_WAGE;
      if (this.money >= wages) { this.money -= wages; this.notes.push(`👷 Paid crew wages: −$${wages}`); } else {
        this.money = 0;
        this.notes.push(`👷 Couldn't make payroll: ${this.crew[this.crew.length - 1].name} quit.`);
        this.setCrew(this.crew.length - 1);
      }
    }
    // the night: grass grows, hedges get shaggy, rival contracts run down
    const growth = WEATHER[this.today].growth;
    this.world.lots.forEach((lot, i) => {
      const st = this.lots[i];
      const mown = this.grass.count(lot.lawnCells) / lot.lawnCells.length >= 0.9;
      st.level = mown ? (st.overgrown ? 1.25 : 0.08) : Math.min(st.overgrown ? 1.6 : 1, st.level + growth);
      if (st.status === 'rival') {
        st.level = Math.min(st.level, 0.2);
        if (--st.rivalDays <= 0) {
          st.status = 'prospect';
          if (st.overgrown) st.level = 1.25;
          st.grumpy = 0.1;
          if (this.open(lot)) this.notes.push(`🚩 #${lot.number} ${cap(lot.owner)} dropped ${RIVAL}. Go knock!`);
        }
      }
    });
    for (const h of this.world.hedges) if (!h.shaggy && --h.regrow <= 0) h.shaggy = true;
    this.checkUnlocks();
    this.yesterday = this.today;
    this.day++;
    this.forecast.shift();
    this.forecast.push(rollWeather(this.forecast[this.forecast.length - 1]));
    this.save();
    this.showEvening();
  }

  private checkUnlocks() {
    const regs = this.regulars;
    this.world.streets.forEach((s, i) => {
      if (s.unlocked || !this.world.streets[i - 1]?.unlocked) return;
      const need = STREETS[i].need;
      if (regs >= need.regulars && this.rep >= need.rep) {
        unlockStreet(this.world, s);
        this.sfx.unlock2();
        this.notes.push(`🛣️ <b>${s.name} is open!</b> Take the cross road at the east end. It has its own gas station at the west end.`);
        this.hud.toast(`🛣️ ${s.name} is open for business!`, 'big');
      }
    });
  }

  private unlockLine() {
    const i = this.world.streets.findIndex((s) => !s.unlocked);
    if (i < 0) return null;
    const need = STREETS[i].need;
    return `🛣️ <b>${STREETS[i].name}</b> opens at ${need.regulars} regulars (you have ${this.regulars}) and ★${need.rep.toFixed(1)} reputation (you have ${this.rep.toFixed(1)}).`;
  }

  private showEvening() {
    const prev = this.day - 2;
    this.hud.evening({
      title: `🌇 ${WEEKDAYS_LONG[prev % 7]} wrap-up · week ${Math.floor(prev / 7) + 1}`,
      earned: this.earnedToday, jobs: this.mownToday, lines: this.notes, money: this.money, rep: this.rep,
      schedule: this.scheduleData(), unlock: this.unlockLine(), up: this.up,
      crew: { count: this.crew.length, max: HELPER_COST.length, cost: HELPER_COST[this.crew.length] ?? null, wage: HELPER_WAGE },
      onBuy: (k) => this.buy(k),
      onHire: () => this.hireCrew(),
      onNext: () => this.startDay(),
      nextLabel: `Start ${WEEKDAYS_LONG[this.weekday]}`,
    });
  }

  private buy(k: UpKey) {
    const def = UPGRADES.find((u) => u.key === k)!;
    const cost = def.costs[this.up[k]];
    if (cost === undefined || this.money < cost) { this.sfx.deny(); return; }
    this.money -= cost;
    const oldMax = this.fuelMax;
    this.up[k]++;
    if (k === 'tank') this.fuel += this.fuelMax - oldMax;
    this.sfx.cash();
    this.save();
    this.showEvening();
  }

  private hireCrew() {
    const cost = HELPER_COST[this.crew.length];
    if (cost === undefined || this.money < cost) { this.sfx.deny(); return; }
    this.money -= cost;
    this.setCrew(this.crew.length + 1);
    this.sfx.hired();
    this.notes.push(`👷 Hired ${this.crew[this.crew.length - 1].name}! They'll mow booked lawns for you.`);
    this.save();
    this.showEvening();
  }

  pause() {
    if (this.phase !== 'play') return;
    this.phase = 'paused';
    this.sfx.drone(0, 0);
    this.hud.pause(
      () => this.resume(),
      () => { this.sfx.setMuted(!this.sfx.muted); this.phase = 'play'; this.pause(); },
      this.sfx.muted,
      () => { this.save(); this.showTitle(); },
      () => { this.hud.controls(() => { this.phase = 'play'; this.pause(); }); },
      { dayLabel: WEEKDAYS[this.weekday], hour: this.hour, money: this.money, rep: this.rep },
    );
  }

  private resume() { if (this.phase === 'paused' || this.phase === 'schedule') { this.hud.close(); this.phase = 'play'; this.engine.resetClock(); } }

  private toggleSchedule() {
    if (this.phase === 'schedule') { this.resume(); return; }
    if (this.phase !== 'play') return;
    this.phase = 'schedule';
    this.sfx.drone(0, 0);
    this.hud.schedule(this.scheduleData(), () => this.resume());
  }

  private scheduleData(): ScheduleData {
    const today = this.weekday;
    const days: ScheduleCell[][] = WEEKDAYS.map(() => []);
    this.world.lots.forEach((lot, i) => {
      const st = this.lots[i];
      const label = `#${lot.number}`;
      for (let d = 0; d < 7; d++) {
        const log = this.week[`${d}:${i}`];
        if (d < today) { if (log) days[d].push({ label, state: log }); continue; }
        if (d === today && log && !st.days.includes(d)) { days[d].push({ label, state: log }); continue; }
        const booked = (st.status === 'client' && st.days.includes(d)) || (d === today && st.status === 'job');
        if (!booked) continue;
        const state = d === today ? (st.doneToday ? 'done' : 'due') : 'later';
        days[d].push({ label, state, crew: d === today && st.crew >= 0 ? this.crew[st.crew]?.name : undefined });
      }
    });
    const forecast = this.forecast.map((w, k) => ({ day: k === 0 && this.phase !== 'evening' ? 'Today' : WEEKDAYS[(today + k) % 7], icon: WEATHER[w].icon, name: WEATHER[w].name, note: WEATHER[w].note }));
    return { week: this.weekNo, today, days, forecast };
  }

  /** Middle-mouse drag orbits the camera around the player; drag up/down tilts a little. */
  private orbitDrag: { x: number; y: number } | null = null;
  /** Seconds the vehicles' auto-follow camera stays out of the way after a manual orbit. */
  private camHoldT = 0;

  private setupOrbit() {
    const el = this.engine.renderer.domElement;
    // stop the browser's middle-click autoscroll stealing the drag
    el.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
    el.addEventListener('pointerdown', (e) => {
      // middle button, or shift-drag for laptops without one
      if (e.button !== 1 && !(e.button === 0 && e.shiftKey)) return;
      e.preventDefault();
      this.orbitDrag = { x: e.clientX, y: e.clientY };
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      const d = this.orbitDrag;
      if (!d) return;
      // the player is looking around on purpose: keep the vehicle's auto-follow off for a bit
      this.camHoldT = 1.8;
      if (Math.abs(e.clientX - d.x) > 0) this.cam.turn(-(e.clientX - d.x) * 0.006);
      // tilt: raise or lower the camera a touch, clamped so you never end up under the ground
      const tilt = -(e.clientY - d.y) * 0.02;
      const yRange = this.cameraView === 'first' ? [1, 3.2] : this.cameraView === 'close' ? [4, 13] : [4.5, 20];
      const zRange = this.cameraView === 'first' ? [-0.5, 1.8] : this.cameraView === 'close' ? [1.5, 8] : [2.2, 12];
      this.cam.o.offset.y = clamp(this.cam.o.offset.y + tilt, yRange[0], yRange[1]);
      this.cam.o.offset.z = clamp(this.cam.o.offset.z - tilt * 0.35, zRange[0], zRange[1]);
      d.x = e.clientX; d.y = e.clientY;
    });
    const end = (e: PointerEvent) => {
      if (!this.orbitDrag) return;
      this.orbitDrag = null;
      if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  private onKey = (code: string, e: KeyboardEvent) => {
    this.sfx.unlock();
    if (this.hud.overlayOpen && this.hud.key(code)) { e.preventDefault(); return; }
    if (code === 'KeyM') this.sfx.setMuted(!this.sfx.muted);
    if (code === 'KeyC' || code === 'Tab') { e.preventDefault(); this.toggleSchedule(); }
    if (this.phase === 'play' && (code === 'Escape' || code === 'KeyP')) this.pause();
    if (this.phase !== 'play') return;
    if (code === 'KeyE') this.mounted !== null ? this.dismount() : this.mount();
    if (code === 'KeyB' && this.mounted !== null) this.toggleBlades();
    if (code === 'KeyG') this.startPour();
    if (code === 'KeyL') this.toggleLoad();
    if (code === 'KeyH' && !this.tutorialOn) this.beginTutorial();
    if (code === 'KeyV') this.cycleCameraView();
    if (code === 'KeyR' && this.orbitDrag === null) {
      // snap the view in behind whatever you're driving (or back to the default facing on foot)
      this.cam.snapAngle(this.mounted !== null ? this.active.yaw : 0);
      this.cam.pull = this.camPull();
    }
    if (code === 'KeyT') this.openTrailer();
  };

  /** Cycle between the three camera framings in the order shown in the controls help. */
  private cycleCameraView() {
    this.cameraView = this.cameraView === 'far' ? 'close' : this.cameraView === 'close' ? 'first' : 'far';
    const presets = {
      far: { offset: [0, 4.6, 8.2], lookAhead: 2.5 },
      close: { offset: [0, 7.8, 4.5], lookAhead: 1.6 },
      first: { offset: [0, 1.7, 0.15], lookAhead: 10 },
    } as const;
    const preset = presets[this.cameraView];
    this.cam.o.offset.set(preset.offset[0], preset.offset[1], preset.offset[2]);
    this.cam.o.lookAhead = preset.lookAhead;
    this.cam.pull = this.camPull();
    this.camHoldT = 1.8;
    this.hud.toast(`Camera: ${this.cameraView === 'far' ? 'third person (far)' : this.cameraView === 'close' ? 'third person (close & above)' : 'first person'}`, 'info', 1500);
  }

  // ---------------------------------------------------------------- the rig (truck + trailer)
  /** Park the whole rig at a spot, with the trailer lined up behind the truck. */
  parkRigAt(x: number, z: number, yaw = Math.PI / 2) {
    this.rigMover.place(x, z, yaw);
    this.rigHome = { x, z, yaw };
    const hx = x - Math.sin(yaw) * 3.2, hz = z - Math.cos(yaw) * 3.2;
    this.trailer = { x: hx - Math.sin(yaw) * 2.4, z: hz - Math.cos(yaw) * 2.4, yaw, vx: 0, vz: 0 };
    this.poseRigStatic(yaw);
  }

  /** L: drop the ramps, or winch the mower back on. Works from either seat. */
  toggleLoad() {
    if (this.phase !== 'play' || this.loading > 0) return;
    if (this.mowerLoaded) {
      // already up there: get the ramps down (from the cab or from beside the trailer)
      this.openRig();
      return;
    }
    if (this.mounted === 'mower') {
      this.hud.toast('🪜 Line the mower up with the back of the trailer and drive up the ramps — or press L to shut the engine off and load it by hand.', 'info', 3600);
      return;
    }
    if (this.mounted === 'rig') {
      // from the cab: hop out and drive the mower on, that's the whole point
      this.hud.toast('Climb out (E), get on the mower and drive it up the ramps onto the trailer.', 'info', 3200);
      return;
    }
    if (this.mowedOffNearby()) { this.startWinch(); this.tutorialFire('load'); return; }
    this.hud.toast('Bring the rig (or yourself) within 6 m of the mower.', 'info', 2400);
  }

  /** The trailer door: where the mower has to be, and which way it faces, to drive up the ramps. */
  get rampMouth() {
    const t = this.trailer;
    // the ramps hang off the back of the trailer, so the mouth is behind it
    return { x: t.x - Math.sin(t.yaw) * 2.6, z: t.z - Math.cos(t.yaw) * 2.6, yaw: t.yaw, lipX: t.x, lipZ: t.z };
  }

  /** Is the mower at the foot of the ramps, pointing up them? */
  private atRamps() {
    const mouth = this.rampMouth;
    const d = Math.hypot(this.mover.x - mouth.x, this.mover.z - mouth.z);
    if (d > RAMP_MOUTH_R) return false;
    // heading up the ramps means pointing the way the trailer points
    let a = this.mover.yaw - mouth.yaw;
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return Math.abs(a) < RAMP_ANGLE;
  }

  /** Driving the mower into the ramp mouth loads it: you end up in the truck. Called every frame. */
  private checkDriveOn(dt: number) {
    if (this.mounted !== 'mower' || this.mowerLoaded || this.loading > 0) return;
    if (this.atRamps()) {
      this.rampT = (this.rampT ?? 0) + dt;
      if (this.rampT > 0.25) {
        this.rampT = 0;
        this.startDriveOn();
      }
    } else this.rampT = 0;
  }

  /** The mower rolls up the ramps, is strapped down, and you find yourself in the truck. */
  private startDriveOn() {
    this.loading = LOAD_TIME;
    this.loadKind = 'load';
    this.driveOn = true;
    this.sfx.mount();
    this.hud.toast('🚜 Up the ramps…', 'info', 1400);
  }

  /** L while on the mower: shut it off and winch it up instead of driving it on. */
  private startWinch() {
    if (this.loading > 0) return;
    this.loading = LOAD_TIME;
    this.loadKind = 'load';
    this.driveOn = false;
    this.sfx.mount();
    this.hud.toast('🪝 Winching the mower on…', 'info', 1400);
  }


  /** Is the mower close enough to winch on? */
  private mowedOffNearby() {
    if (this.mowerLoaded) return false;
    return Math.min(
      Math.hypot(this.active.x - this.mowerPark.x, this.active.z - this.mowerPark.z),
      Math.hypot(this.rigMover.x - this.mowerPark.x, this.rigMover.z - this.mowerPark.z),
    ) <= RIG_RANGE;
  }

  private startRig() {
    // the trailer picks up from where it was left
    this.trailer.vx = 0;
    this.trailer.vz = 0;
  }

  private stopRig() {
    this.rigHome = { x: this.rigMover.x, z: this.rigMover.z, yaw: this.rigMover.yaw };
  }

  /** Draw the truck at the rig's position and swing the trailer along behind it. */
  private poseRig(dt: number, t: number, running: boolean) {
    const m = this.rigMover;
    const { root, body } = this.truck;
    root.position.set(m.x, 0, m.z);
    root.rotation.y = m.yaw;
    body.position.y = running ? Math.sin(t * 42) * 0.006 : 0;
    body.rotation.x = m.leanX;
    body.rotation.z = m.leanZ;
    const fwd = m.vx * Math.sin(m.yaw) + m.vz * Math.cos(m.yaw);
    for (const w of this.truck.wheels) w.rotation.x += (fwd * dt) / 0.5;
    // the tow ball in world space
    const hx = m.x - Math.sin(m.yaw) * 3.2, hz = m.z - Math.cos(m.yaw) * 3.2;
    // a rigid drawbar: the trailer always sits DRAW m behind the ball, swinging on its own heading.
    // Its yaw lags toward "pointing at the ball", which is the swing you see in the mirror.
    const DRAW = 2.4;
    if (this.mounted === 'rig') {
      const want = Math.atan2(hx - this.trailer.x, hz - this.trailer.z);
      this.trailer.yaw = lerpAngle(this.trailer.yaw, want, Math.min(1, dt * 7));
    }
    const tOldX = this.trailer.x, tOldZ = this.trailer.z;
    this.trailer.x = hx - Math.sin(this.trailer.yaw) * DRAW;
    this.trailer.z = hz - Math.cos(this.trailer.yaw) * DRAW;
    if (dt > 0) {
      this.trailer.vx = (this.trailer.x - tOldX) / dt;
      this.trailer.vz = (this.trailer.z - tOldZ) / dt;
    }
    this.trailerModel.root.position.set(this.trailer.x, 0, this.trailer.z);
    this.trailerModel.root.rotation.y = this.trailer.yaw;
    // a tool you're carrying is off the rack
    TOOLS.forEach((t, i) => { const g = this.rackTools[i]; if (g) g.visible = this.tool !== t.id; });
    const tfwd = this.trailer.vx * Math.sin(this.trailer.yaw) + this.trailer.vz * Math.cos(this.trailer.yaw);
    for (const w of this.trailerModel.wheels) w.rotation.x += (tfwd * dt) / 0.34;
  }

  /** Pose the rig with no dt, for parking on load. */
  private poseRigStatic(yaw: number) {
    const m = this.rigMover;
    this.truck.root.position.set(m.x, 0, m.z);
    this.truck.root.rotation.y = yaw;
    this.trailerModel.root.position.set(this.trailer.x, 0, this.trailer.z);
    this.trailerModel.root.rotation.y = this.trailer.yaw;
  }

  /** Can the rig be dropped here? It needs open ground, clear of houses and hedges. */
  private rigSpotFree(x: number, z: number) {
    if (x < MIN_X + 4 || x > MAX_X - 4 || z < MIN_Z + 4 || z > MAX_Z - 4) return false;
    const near = Math.abs(z - streetZ(streetAt(z)));
    if (near > YARD_ROAD_MAX) return false;
    const R = 2.6;
    for (const b of this.world.boxes) {
      const cx = Math.min(Math.max(x, b.minX), b.maxX), cz = Math.min(Math.max(z, b.minZ), b.maxZ);
      if (Math.hypot(x - cx, z - cz) < R) return false;
    }
    // not on top of a house, driveway hedge or the mower
    const c = this.cellAt(x, z);
    if (c >= 0 && this.world.kind[c] === K_BED) return false;
    return true;
  }

  /**
   * The arrow above the player when you're stranded: out of fuel with nothing in the can. It points
   * at the nearest pump (and to the rig, if that's closer and has fuel).
   */
  private updateFuelArrow(dt: number, t: number) {
    const low = this.fuel / Math.max(1, this.fuelMax) < 0.2;
    // where you'd actually take the machine: the tank sits in the mower, not in your boots
    const atPump = this.nearestPump().d < PUMP_R + 1;
    const show = low && this.canFuel <= 0.5 && !atPump && !this.refueling &&
      this.phase !== 'title' && this.phase !== 'evening' && this.phase !== 'paused' && this.phase !== 'schedule';
    this.fuelArrow.visible = show;
    if (!show) return;
    const p = this.active;
    // aim at the nearest pump
    const { pump } = this.nearestPump();
    const tx = pump.x, tz = pump.z;
    const yaw = Math.atan2(tx - p.x, tz - p.z);
    const bob = Math.sin(t * 2.4) * 0.12;
    this.fuelArrow.position.set(p.x, 2.9 + bob, p.z);
    this.fuelArrow.rotation.y = yaw;
    const pulse = 1 + Math.sin(t * 5) * 0.06;
    this.fuelArrow.scale.setScalar(pulse);
    void dt;
  }

  // ---------------------------------------------------------------- tutorial
  /** A short guided tour on a new game: one card at a time, dismissed with the action it teaches. */
  private showTutorial(idx: number) {
    if (!this.tutorialOn) return;
    this.tutorialStep = idx;
    this.tutT = 0;
    const steps = TUTORIAL_STEPS;
    if (idx >= steps.length) { this.endTutorial(); return; }
    const s = steps[idx];
    this.hud.tutorial({
      step: idx, total: steps.length, icon: s.icon, title: s.title, body: s.body, keys: s.keys,
      onNext: () => this.advanceTutorial(),
      onSkip: () => this.endTutorial(true),
    });
  }

  private advanceTutorial() {
    if (this.tutorialStep + 1 >= TUTORIAL_STEPS.length) { this.endTutorial(); return; }
    this.showTutorial(this.tutorialStep + 1);
  }

  private endTutorial(skipped = false) {
    if (!this.tutorialOn) return;
    this.tutorialOn = false;
    this.tutorialDone = true;
    this.hud.hideTutorial();
    this.hud.toast(skipped ? 'Tutorial skipped. Press ? in the pause menu to see the controls.' : '🎓 That\'s everything you need. Go get some customers!', skipped ? 'info' : 'good', 3400);
    this.save();
  }

  /** Called from gameplay to move past a tutorial card without needing the Next button. */
  private tutorialFire(what: string) {
    if (!this.tutorialOn) return;
    const step = TUTORIAL_STEPS[this.tutorialStep];
    if (step?.done === what) this.advanceTutorial();
  }

  /** If the player never presses the button, a card still moves on after a while of playing. */
  private tutorialTick(dt: number) {
    if (!this.tutorialOn) return;
    if (this.hud.overlayOpen) return;
    this.tutT += dt;
    if (this.tutT > 18) this.advanceTutorial();
  }

  // ================================================================ save
  private save() {
    try { localStorage.removeItem('li_save_v2'); localStorage.removeItem('li_save_v3'); } catch { /* storage blocked */ }
    const s: SaveFile = {
      v: 4, money: this.money, rep: this.rep, day: this.day, fuel: this.fuel, up: this.up,
      rigHome: this.rigHome, mowerLoaded: this.mowerLoaded, tool: this.tool, toolFuel: this.toolFuel,
      tutDone: this.tutorialDone,
      crew: this.crew.length, streets: this.world.streets.filter((x) => x.unlocked).length,
      forecast: this.forecast, week: this.week, hedges: this.world.hedges.map((h) => (h.shaggy ? 0 : h.regrow)),
      clippings: this.clippings.save(), difficulty: this.difficulty,
      can: this.canFuel / Math.max(1, this.fuelMax),
      lots: this.lots.map((l, i) => ({
        status: (l.status === 'job' && this.difficulty !== 'easy') || l.status === 'declined' ? 'prospect' : l.status,
        grumpy: l.grumpy, pay: l.pay, days: l.days, services: l.services, strikes: l.strikes, good: l.good, rivalDays: l.rivalDays, level: l.level, overgrown: l.overgrown,
        cutCells: this.difficulty === 'easy' && l.status === 'job'
          ? [...this.world.lots[i].lawnCells, ...this.world.lots[i].edgeCells].filter((c) => this.grass.isCut(c))
          : undefined,
      })),
    };
    try { localStorage.setItem(SAVE_KEY, JSON.stringify(s)); } catch { /* storage blocked */ }
  }

  private readSave(): SaveFile | null {
    try {
      const key = localStorage.getItem(SAVE_KEY) ? SAVE_KEY : localStorage.getItem('li_save_v3') ? 'li_save_v3' : 'li_save_v2';
      const raw = JSON.parse(localStorage.getItem(key) ?? 'null') as (SaveFile & { v: number }) | null;
      if (!raw || (raw.v !== 4 && raw.v !== 3 && raw.v !== 2)) return null;
      // older saves predate the spare can: top it up
      if (raw.can === undefined) raw.can = CAN_FRACTION;
      // and the rig: it starts parked by the pump
      if (!raw.rigHome) raw.rigHome = { ...RIG_HOME };
      if (raw.mowerLoaded === undefined) raw.mowerLoaded = false;
      if (raw.tool === undefined) raw.tool = null;
      if (raw.toolFuel === undefined) raw.toolFuel = 60;
      if (raw.tutDone === undefined) raw.tutDone = true;
      raw.v = 4;
      return raw;
    } catch { return null; }
  }

  /** The mover you're controlling right now: the rig, the mower, or your feet. */
  get active() { return this.mounted === 'rig' ? this.rigMover : this.mounted === 'mower' ? this.mover : this.feet; }

  // ================================================================ frame
  private frame = (dt: number, t: number) => {
    this.grass.update(dt, t);
    const live = this.phase === 'play' || this.phase === 'dialog' || this.phase === 'tow';
    switch (this.phase) {
      case 'title': this.updateTitle(dt); break;
      case 'play': this.play(dt, t); break;
      case 'dialog': { const a = this.active; a.vx *= 0.8; a.vz *= 0.8; this.cam.update(dt, a.x, a.z); break; }
      case 'tow': this.updateTow(dt); break;
      default: break;
    }
    if (live) this.squash.update(dt);
    const running = live && this.phase !== 'tow';
    // the mower: driven, parked, or strapped to the trailer. The seat is only occupied when you're
    // in it (and obviously never when the mower is shut away on the trailer).
    this.model.driver.visible = this.mounted === 'mower' && !this.mowerLoaded;
    if (this.mowerLoaded) {
      // strapped across the trailer deck, wheels turned in
      this.model.root.visible = this.trailerModel.root.visible;
      this.model.driver.visible = false;
      this.model.root.position.set(this.trailer.x, 0.6, this.trailer.z);
      this.model.root.rotation.y = this.trailer.yaw + Math.PI / 2;
      this.model.body.position.y = 0;
      this.model.body.rotation.set(0, 0, 0);
      if (this.blades) this.model.blade.rotation.y += dt * 6;
    } else if (this.loading > 0 && this.loadKind === 'load') {
      // rolling up the ramps onto the deck: it drives itself up (nose first), then settles onto the
      // tray. `driveOn` is the mower driving on; otherwise a winch drags it.
      const k = 1 - this.loading / LOAD_TIME;
      const from = this.driveOn ? { x: this.mover.x, z: this.mover.z } : this.mowerPark;
      const to = { x: this.trailer.x, z: this.trailer.z };
      this.model.root.visible = true;
      this.model.driver.visible = this.driveOn;
      // ease up the ramp: flat on the ground, then up onto the 0.6 m deck for the last third
      const lift = Math.min(1, Math.max(0, (k - 0.55) / 0.45));
      this.model.root.position.set(from.x + (to.x - from.x) * k, 0.6 * lift, from.z + (to.z - from.z) * k);
      // nose stays pointing up the ramps (the trailer's own heading) rather than the strapped pose
      this.model.root.rotation.set(-0.28 * (1 - lift), this.trailer.yaw, 0);
      this.model.body.position.y = 0;
    } else if (this.mounted === 'mower') {
      this.model.root.visible = true;
      poseBody(this.model.root, this.model.body, this.mover, this.squash);
      animateMower(this.model, this.mover.yaw, this.mover.vx, this.mover.vz, dt, t, running, this.blades);
    } else {
      this.model.root.visible = true;
      this.model.root.position.set(this.mowerPark.x, 0, this.mowerPark.z);
      this.model.root.rotation.y = this.mowerPark.yaw;
      this.model.body.position.y = 0;
      if (this.blades && live) this.model.blade.rotation.y += dt * 6;
      const lamp = this.model.bladeLamp.material as THREE.MeshStandardMaterial;
      lamp.color.set(this.blades ? '#7dff9a' : '#5a2b2b');
      lamp.emissive.set(this.blades ? '#7dff9a' : '#3a1414');
      lamp.emissiveIntensity = this.blades ? 0.8 : 0.3;
    }
    // the rig: driven with the trailer trailing behind, or sitting parked at the yard
    this.poseRig(dt, t, running);
    // the walker
    {
      const w = this.walker;
      const onFoot = this.mounted === null;
      w.root.visible = onFoot;
      if (onFoot) {
        poseBody(w.root, w.body, this.feet, this.squash);
        animateWalker(w, dt, this.feet.speed, this.phase === 'play', t);
        // carrying something keeps that arm up out of the walk cycle
        if (this.tool) this.poseTool(dt, t);
      } else if (this.toolModel) this.toolModel.root.visible = false;
    }
    if (this.phase !== 'play') {
      for (const c of this.crew) c.npc.update(0, this.world, t);
      this.rival.npc.update(0, this.world, t);
    }
    this.updateWeather(dt, live);
    this.updateGnomes(dt);
    this.updateMarkers(t);
    this.updateFades(dt);
    this.updateLighting();
    this.updateSky(dt);
    this.culler.update(dt, this.engine.camera);
    this.grass.updateLod(this.engine.camera.position);
    this.updateShadows();
    this.leaves.update(dt, t, this.wx.wind, this.onLeafLand);
    this.clippings.update(dt);
    if (this.phase === 'play') this.refillCanAtPump(dt);
    this.updateFuelArrow(dt, t);
    this.clips.update(dt, this.mover.x, 0.4, this.mover.z);
    this.sparks.update(dt, this.mover.x, 0.4, this.mover.z);
    this.smoke.update(dt, this.mover.x, 0.9, this.mover.z);
    this.exhaustPuffs(dt);
    this.popups.update(dt, this.engine.camera);
    this.texT -= dt;
    if (this.texT <= 0) { this.texT = 0.1; this.grass.flush(); }
    this.hudT -= dt;
    if (this.hudT <= 0 && live) { this.hudT = 0.1; this.pushHud(); }
    this.mapT -= dt;
    if (this.mapT <= 0) { this.mapT = 0.2; this.drawMinimap(); }
  };

  /** A leaf just landed: a tiny puff of dust where it settles. */
  private onLeafLand = (l: Leaf) => {
    if (Math.random() < 0.25) this.clips.spawn(l.x, 0.06, l.z, (Math.random() - 0.5) * 0.8, 0.4, (Math.random() - 0.5) * 0.8, 0.55, 0.35, 0.16, 0.06, 0.35, 9);
    // a leaf that settles in someone's yard belongs to that yard now
    const c = this.cellAt(l.x, l.z);
    const o = c >= 0 ? this.world.owner[c] : -1;
    if (o >= 0 && this.open(this.world.lots[o])) l.lot = o;
  };

  private updateTitle(dt: number) {
    this.menuT += dt;
    const a = this.menuT * 0.06;
    const cam = this.engine.camera;
    cam.position.set(44 + Math.sin(a) * 46, 32, Math.cos(a) * 46);
    cam.lookAt(44, 0, 0);
  }

  /**
   * Keys are screen-relative: "up" always means away from the camera. The stick is turned by the
   * camera's yaw each frame, so the chase view and a hand-orbited view both steer true.
   * Used on foot, which glides in any direction. Vehicles do NOT use this: their cameras
   * swing behind them while driving forward, and a camera-relative stick would have its
   * meaning rotated underneath the driver mid-turn (the "controls go crazy" spiral).
   */
  private stick() {
    const raw = this.controls.read();
    if (raw.m < 0.02) return { ...raw, x: 0, z: 0 };
    const c = Math.cos(this.cam.angle), s = Math.sin(this.cam.angle);
    // The camera looks along (sin, cos) of its angle, so "up" must push that way and screen-right
    // is (-cos, sin) in world space (three.js cameras have +X pointing screen-left when looking +Z).
    // Getting these signs wrong is the difference between driving away from the camera and driving
    // into it, so they're spelled out rather than folded into one rotate-by-angle expression.
    return { ...raw, x: -raw.x * c - raw.z * s, z: raw.x * s - raw.z * c };
  }

  /**
   * Vehicle controls: heading-relative throttle + steer, independent of the camera angle.
   * W / up is throttle forward, S / down is reverse, A / D steer left / right. Because the
   * camera can freely swing behind the vehicle without touching these, auto-follow can't
   * mess the controls up. A touch stick works the same way, while mobile also has separate hold
   * pedals and steering buttons so both can be used at once without fighting a diagonal stick.
   */
  private driveInput() {
    const raw = this.controls.read();
    const left = this.touchDriveKeys.has('left'), right = this.touchDriveKeys.has('right');
    const forward = this.touchDriveKeys.has('forward'), reverse = this.touchDriveKeys.has('reverse');
    const throttle = forward || reverse ? Number(forward) - Number(reverse) : clamp(-raw.z, -1, 1);
    // With the mower/truck facing +Z, +X is screen-left from the chase-camera view,
    // so invert horizontal input to make left/right steering match the displayed controls.
    const steer = left || right ? Number(left) - Number(right) : -clamp(raw.x, -1, 1);
    return { ...raw, throttle, steer, m: Math.max(raw.m, Math.abs(throttle), Math.abs(steer)) };
  }

  private play(dt: number, t: number) {
    this.hour += dt / SEC_PER_HOUR;
    if (this.hour >= DAY_END) { this.hour = DAY_END; this.endDay(); return; }

    const m = this.active;
    // vehicles drive on heading-relative throttle + steer; on foot glides camera-relative.
    // See driveInput() for why vehicles can't use the camera stick.
    const inp = this.mounted === null ? this.stick() : null;
    const drv = this.mounted !== null ? this.driveInput() : null;
    this.boost = this.mounted === 'mower' && !!drv && drv.boost && drv.m > 0.1;
    // rain makes the grass slick: slower to grip, slower to stop (better tyres help)
    const grip = this.mounted === 'mower' && this.today === 'rain' ? 0.42 + 0.17 * this.up.tires : this.mounted === 'rig' && this.today === 'rain' ? 0.6 + 0.13 * this.up.tires : 1;
    if (this.mounted === 'mower') {
      m.o.maxSpeed = this.speedMax;
      m.o.accel = 10 * grip;
      m.o.decel = 7 * grip;
      m.o.turnRate = 10 * (0.55 + 0.45 * grip);
    } else if (this.mounted === 'rig') {
      m.o.maxSpeed = RIG_SPEED;
      m.o.accel = 7 * grip;
      m.o.decel = 5.2 * grip;
      m.o.turnRate = 5.5 * (0.7 + 0.3 * grip);
    }
    // the mower is out of fuel; the rig is out of fuel with an empty can
    const dry = this.mounted !== null && this.fuel <= 0;
    // the mower is a zero-turn (it spins in place with no throttle); the truck is not
    const hit = this.mounted !== null && drv
      ? m.updateCar(
        dt, dry ? 0 : drv.throttle, dry ? 0 : drv.steer, this.world,
        this.boost ? 1.35 : 1, this.mounted === 'mower' ? 2.4 : 0, this.mounted === 'mower' ? 9 : 5.5,
      )
      : m.update(dt, dry || !inp ? 0 : inp.x, dry || !inp ? 0 : inp.z, dry || !inp ? 0 : inp.m, this.world, this.boost ? 1.35 : 1);
    if (this.mounted !== null && m.speed > 0.1) this.grass.press(m.x, m.z, m.vx, m.vz, this.mounted === 'rig' ? 1.7 : 1.2);
    if (this.mounted === 'mower' && m.speed > 0.1) this.clippings.mowerPass(m.x, m.z, m.yaw, m.speed, 1.1);
    this.bumpCd -= dt;
    if (hit.impact > 2.4 && this.bumpCd <= 0) this.bump(hit.impact, hit.nx, hit.nz);
    const maxSp = this.mounted === 'rig' ? RIG_SPEED : this.mounted === 'mower' ? this.speedMax : this.feet.o.maxSpeed;
    const frac = Math.min(1, m.speed / maxSp);

    // driving the mower into the ramp mouth is how you load it
    this.checkDriveOn(dt);

    let cutNow = 0;
    if (this.mounted === 'mower') {
      cutNow = this.blades && !dry ? this.cutAround(dt) : this.idleDeck(dt);
      if (this.blades && !dry) this.deckBlast(dt); else this.pushLeaves(dt);
      this.squashFlowers();
      this.vacuumLeaves(dt);
      if (this.blades) this.trimHedges();
    } else if (this.mounted === 'rig') {
      // the rig is just transport: bump leaves about, don't cut anything
      if (m.speed > 0.4) this.pushLeaves(dt);
    } else {
      this.walkAbout(dt);
      this.toolTankTopUp(dt);
      this.trailerPrompt();
      // A hand tool runs while F is held. The walker also turns to face the nearest thing the tool
      // can work on, so you never have to line it up by eye — this is also what makes the tools
      // usable at all, previously you had to be facing the exact spot.
      this.aimTool(dt);
      if (this.controls.has('tool') || this.touchToolHeld) this.useTool(dt); else this.toolActive = false;
    }
    this.updatePrompt();
    this.loadUpdate(dt);
    this.updateNpcs(dt, t);
    this.updateFuel(dt, frac, cutNow);
    if (this.phase !== 'play') return;

    const cell = this.cellAt(m.x, m.z);
    this.curLot = cell >= 0 ? this.world.owner[cell] : -1;
    this.checkKnock();
    this.checkT -= dt;
    if (this.checkT <= 0) { this.checkT = 0.2; this.checkJobs(); }
    this.tutorialTick(dt);

    if (this.mounted !== null && m.speed > 2) this.tutorialFire('drive');
    if (this.mounted === 'mower') this.sfx.drone(0.45 + frac * 0.4 + Math.min(0.3, cutNow * 0.05), frac * (this.boost ? 1.3 : 1) + Math.min(0.5, cutNow * 0.06));
    else if (this.mounted === 'rig') this.sfx.drone(0.3 + frac * 0.35, frac * 1.1);
    else this.sfx.drone(0, 0);

    // Third-person camera. On foot the player owns the view angle: it only turns when they
    // drag it or press R, because walking keys are camera-relative and a chasing view would
    // rotate the controls underneath them (the old "controls go crazy" spiral). Vehicles
    // drive on heading-relative throttle + steer, so the camera can safely swing behind
    // them. It does so only while driving forward — reversing, idling, spinning in place
    // and parking leave the view where the player put it, and a manual orbit pauses the
    // follow for a moment so you can look at the trailer, the deck or a house.
    this.camHoldT = Math.max(0, this.camHoldT - dt);
    if (this.mounted !== null && this.orbitDrag === null && this.camHoldT <= 0) {
      this.cam.followHeading(dt, m.yaw, m.forwardSpeed);
    }
    this.cam.update(dt, m.x, m.z, m.vx, m.vz, this.boost);
    // a bigger vehicle wants a wider view; this only changes distance and height, never the angle
    this.cam.setPull(this.camPull(), this.orbitDrag === null ? dt : 0);
  }

  /** How far back and up the camera sits for the active view and subject. */
  private camPull() {
    if (this.cameraView !== 'far') return 1;
    return this.mounted === 'rig' ? 1.9 : this.mounted === 'mower' ? 1.4 : 0.95;
  }

  // ---------------------------------------------------------------- on foot
  /** Rough walking: brush the hedges and kick up any leaves you scuff through. */
  /** A wisp of exhaust from the pipe while the engine runs: grey, drifting up and back. */
  private exhaustPuffs(dt: number) {
    const running = this.riding || this.blades;
    if (!running) return;
    this.puffT -= dt;
    if (this.puffT > 0) return;
    this.puffT = 0.1 + Math.random() * 0.1;
    const m = this.mover;
    const p = this.model.pipeTip;
    // particle space is world space: the mower model sits at the mover's x/z
    const x = m.x + p.x, y = p.y + 0.25, z = m.z + p.z;
    const k = this.riding ? 0.5 : 0.75;
    this.smoke.spawn(x, y, z, (Math.random() - 0.5) * 0.3, 0.55 + Math.random() * 0.35, (Math.random() - 0.5) * 0.3,
      0.55 * k, 0.55 * k, 0.58 * k, 0.5 + Math.random() * 0.4, 0.55, 0);
  }

  private walkAbout(dt: number) {
    const f = this.feet;
    if (f.speed > 0.6) {
      this.leaves.gust(f.x, f.z, 0.55, 1.5, 0.7);
      this.squashFlowers();
      this.walkT -= dt;
      if (this.walkT <= 0) { this.walkT = 0.34; this.sfx.walk(Math.min(3, Math.floor(f.speed))); }
    }
    // the deck blast: leaves near the parked mower lift and tumble while the blades spin
    if (this.blades && !this.mowerLoaded) {
      this.deckT -= dt;
      if (this.deckT <= 0) { this.deckT = 0.2; this.leaves.gust(this.mowerPark.x, this.mowerPark.z, 1.6, 1.2, 1.6); }
    }
    void dt;
  }

  /** Aim the deck at what is under it without turning the blade: pushes leaves around. */
  private idleDeck(dt: number) {
    const m = this.mover;
    const n = this.leaves.gust(m.x, m.z, 1.5, 0.9, 1.1);
    if (n > 0 && Math.random() < 0.3) this.sfx.leaf();
    void dt;
    return 0;
  }

  /** With the blades off the deck still shoves leaves along the grass at low speed. */
  private pushLeaves(dt: number) {
    const m = this.mover;
    if (m.speed < 0.3) return;
    this.deckT -= dt;
    if (this.deckT > 0) return;
    this.deckT = 0.12;
    this.leaves.gust(m.x, m.z, 1.3, 0.5, 1.0);
  }

  /** Step out of whichever vehicle you're in, onto its left side. */
  dismount() {
    if (this.mounted === null || this.phase !== 'play' || this.loading > 0) return;
    const rig = this.mounted === 'rig';
    const m = this.active;
    if (m.speed > (rig ? 2.0 : 1.6)) { this.hud.toast('Slow down before hopping off!', 'bad', 1800); return; }
    // park it where it stands
    if (rig) this.stopRig();
    else {
      this.mowerPark = { x: m.x, z: m.z, yaw: m.yaw };
      const wasBlades = this.blades;
      this.blades = false;
      if (wasBlades) {
        this.sfx.blade(false);
        this.hud.toast('🛑 Blades stopped so it is safe to walk around. Press B when you are back on.', 'info', 3600);
      }
      this.tutorialFire('blades');
    }
    // Step out beside the machine. The mower is a collider, so let the walker settle against it and
    // accept whichever side actually gets you clear of it — the old check only asked whether you had
    // moved away from the seat point, which passed while you were still standing inside the mower.
    const rx = Math.cos(m.yaw), rz = -Math.sin(m.yaw);
    const R = m.o.radius + this.feet.o.radius + 0.25;
    const seat = rig ? this.rigMover : this.mover;
    this.mounted = null;
    const need = m.o.radius + this.feet.o.radius * 0.9;
    const spots: [number, number][] = [[rx * R, rz * R], [-rx * R, -rz * R], [rx * R * 1.7, rz * R * 1.7], [-rx * R * 1.7, -rz * R * 1.7], [0, -R * 2]];
    let placed = false;
    for (const [dx, dz] of spots) {
      this.feet.place(seat.x + dx, seat.z + dz, seat.yaw);
      this.feet.collide(this.world);
      if (Math.hypot(this.feet.x - seat.x, this.feet.z - seat.z) >= need) { placed = true; break; }
    }
    if (!placed) {
      // nowhere clear: step out anyway, as far from the machine as the free side allows
      let best = { x: seat.x + rx * R, z: seat.z + rz * R }, bestD = -1;
      for (const [dx, dz] of spots) {
        this.feet.place(seat.x + dx, seat.z + dz, seat.yaw);
        this.feet.collide(this.world);
        const d = Math.hypot(this.feet.x - seat.x, this.feet.z - seat.z);
        if (d > bestD) { bestD = d; best = { x: this.feet.x, z: this.feet.z }; }
      }
      this.feet.place(best.x, best.z, seat.yaw);
    }
    this.squash.reset();
    this.squash.jump(2.6);
    this.sfx.dismount();
    this.cam.snap(this.feet.x, this.feet.z, this.feet.yaw);
    this.popups.spawn('on foot', seat.x, 1.6, seat.z, '#e8f4ff', 0.9, 0.8);
    if (!this.walkHinted) {
      this.walkHinted = true;
      this.hud.toast('🚶 On foot. Walk up to a door and knock, or over to the trailer to swap equipment. E climbs back in.', 'info', 4600);
    }
    this.tutorialFire('walk');
  }

  /** Climb into whichever of the two vehicles is nearest (and close enough). */
  mount() {
    if (this.mounted !== null || this.phase !== 'play' || this.loading > 0) return;
    const f = this.feet;
    const rigD = Math.hypot(f.x - this.rigMover.x, f.z - this.rigMover.z);
    const mowerD = this.mowerLoaded ? Infinity : Math.hypot(f.x - this.mowerPark.x, f.z - this.mowerPark.z);
    const rigR = this.rigMover.o.radius + 1.6, mowerR = this.mover.o.radius + 1.4;
    const canRig = rigD < rigR, canMower = mowerD < mowerR;
    if (!canRig && !canMower) {
      if (this.mowerLoaded) this.hud.toast('Walk over to the truck (or roll the mower off the trailer) and press E.', 'info', 2200);
      else this.hud.toast('Walk over to the mower or the truck and press E to climb in.', 'info', 2000);
      return;
    }
    const useRig = canRig && (!canMower || rigD <= mowerD);
    this.squash.reset();
    this.squash.jump(2.2);
    this.sfx.mount();
    if (useRig) {
      this.mounted = 'rig';
      // drop the trailer behind wherever the truck was left
      this.startRig();
      this.cam.snap(this.rigMover.x, this.rigMover.z, this.rigMover.yaw);
    } else {
      this.mounted = 'mower';
      this.mover.place(this.mowerPark.x, this.mowerPark.z, this.mowerPark.yaw);
      this.cam.snap(this.mover.x, this.mover.z, this.mover.yaw);
      this.tutorialFire('mower');
    }
  }

  /** Roll the mower off the trailer so you can drive it. */
  openRig() {
    if (this.phase !== 'play') return;
    // on foot you can still work the ramps, as long as you're at the trailer
    if (this.mounted === null) {
      const near = Math.min(
        Math.hypot(this.feet.x - this.trailer.x, this.feet.z - this.trailer.z),
        Math.hypot(this.feet.x - this.rigMover.x, this.feet.z - this.rigMover.z),
      );
      if (near > 7) { this.hud.toast('Walk over to the trailer to drop the ramps.', 'info', 1800); return; }
      this.rigMover.vx = this.rigMover.vz = 0;
    } else if (this.mounted !== 'rig') {
      this.hud.toast('Get off the mower first (E), then head for the trailer.', 'info', 2000);
      return;
    }
    const m = this.rigMover;
    if (m.speed > 0.4) { this.hud.toast('Stop the truck before dropping the ramps.', 'info', 1800); return; }
    if (!this.mowerLoaded) { this.hud.toast('The mower is already off the trailer.', 'info', 1600); return; }
    if (this.loading > 0) return;
    // there has to be somewhere for the mower to land: the back of the trailer, clear of walls
    const bx = this.trailer.x - Math.sin(this.trailer.yaw) * 2.6;
    const bz = this.trailer.z - Math.cos(this.trailer.yaw) * 2.6;
    if (!this.rigSpotFree(bx, bz)) {
      this.hud.toast('No room behind the trailer — swing it out into open ground first.', 'bad', 2600);
      return;
    }
    this.loading = LOAD_TIME;
    this.loadKind = 'unload';
    this.sfx.mount();
    this.hud.toast('🪜 Dropping the ramps…', 'info', 1400);
  }

  /** Drag the mower back onto the trailer with the winch. */
  private loadMower() {
    if (this.mounted === null || this.loading > 0) return;
    const near = this.mowerLoaded
      ? Infinity
      : Math.min(
        Math.hypot(this.feet.x - this.mowerPark.x, this.feet.z - this.mowerPark.z),
        Math.hypot(this.rigMover.x - this.mowerPark.x, this.rigMover.z - this.mowerPark.z),
      );
    if (near > RIG_RANGE) { this.hud.toast('Bring the rig closer to the mower, or drive it nearer. (L)', 'info', 2200); return; }
    this.loading = LOAD_TIME;
    this.loadKind = 'load';
    this.sfx.mount();
    this.hud.toast('🪝 Winching the mower on…', 'info', 1400);
  }

  /** Finish a winch cycle: the mower ends up on the trailer, or rolled off its ramps. */
  private loadUpdate(dt: number) {
    if (this.loading <= 0) return;
    this.loading -= dt;
    // a little dust and a clank from the ramps
    if (Math.random() < 0.4) {
      const p = this.loadKind === 'load' ? this.mowerPark : this.trailer;
      this.clips.spawn(p.x + (Math.random() - 0.5) * 2, 0.1, p.z + (Math.random() - 0.5) * 2, 0, 0.6, 0, 0.6, 0.55, 0.45, 0.08, 0.5, 9);
    }
    if (this.loading > 0) return;
    if (this.loadKind === 'load') {
      this.mowerLoaded = true;
      // you're in the truck: the engine is off on the mower and you're strapped into the cab
      this.blades = false;
      this.mounted = 'rig';
      // park the trailer where it stands, the mower rides on it
      this.trailer = { ...this.trailer };
      this.rigMover.place(this.rigMover.x, this.rigMover.z, this.rigMover.yaw);
      this.feet.place(this.rigMover.x, this.rigMover.z, this.rigMover.yaw);
      this.driveOn = false;
      this.sfx.cash();
      this.cam.snap(this.rigMover.x, this.rigMover.z, this.rigMover.yaw);
      this.hud.toast('✅ Mower strapped down. You are in the truck — drive to the next yard.', 'good', 3600);
      this.tutorialFire('load');
    } else {
      this.mowerLoaded = false;
      // roll it off the back of the trailer, facing away
      const bx = this.trailer.x - Math.sin(this.trailer.yaw) * 2.6;
      const bz = this.trailer.z - Math.cos(this.trailer.yaw) * 2.6;
      this.mowerPark = { x: bx, z: bz, yaw: this.trailer.yaw };
      this.mover.place(bx, bz, this.trailer.yaw);
      this.mounted = 'mower';
      this.blades = false;
      this.sfx.dismount();
      this.hud.toast('🚜 Mower is down the ramps. Press B to spin the blades up.', 'good', 3000);
      this.cam.snap(bx, bz, this.trailer.yaw);
    }
  }

  /** The trailer menu: swap the hand tool, or drop the mower off / winch it back on. */
  openTrailer() {
    if (this.phase !== 'play') return;
    if (this.mounted !== null) {
      // in a seat you can't reach the tools, but the ramps are right there
      this.hud.toast(this.mowerLoaded
        ? 'Hop out (E) to reach the tools — or press L to drop the ramps and roll the mower off.'
        : 'Hop out (E) to get at the equipment on the trailer.', 'info', 2600);
      return;
    }
    const near = Math.min(
      Math.hypot(this.feet.x - this.trailer.x, this.feet.z - this.trailer.z),
      Math.hypot(this.feet.x - this.rigMover.x, this.feet.z - this.rigMover.z),
    );
    if (near > 7) { this.hud.toast('Walk over to the trailer to swap equipment (T).', 'info', 2000); return; }
    const none = this.tool === null;
    const opts: DialogOption[] = TOOLS.map((t, i) => ({
      label: `${t.icon} ${t.name}`, sub: `${t.desc} · ${this.tool === t.id ? 'in hand' : 'take'}`, key: String(i + 1),
      primary: this.tool !== t.id,
      onPick: () => { this.pickTool(this.tool === t.id ? null : t.id); },
    }));
    opts.push({
      label: none ? '🧤 Nothing' : '🧤 Put everything down',
      sub: 'walk and knock hands-free', key: '0', onPick: () => this.pickTool(null),
    });
    opts.push({
      label: this.mowerLoaded ? '🚜 Roll the mower off' : '🪝 Winch the mower on (or drive it up)',
      sub: this.mowerLoaded ? 'drop the ramps and drive it off' : 'drive it up the ramps yourself · L is the quick winch', key: 'L', onPick: () => {
        this.hud.close(); this.phase = 'play';
        if (this.mowerLoaded) this.openRig(); else this.loadMower();
      },
    });
    opts.push({ label: 'Done', key: 'Esc', onPick: () => this.closeDialog() });
    const rows = TOOLS.map((t) => {
      const has = this.tool === t.id;
      return `<div class="tool-row${has ? ' on' : ''}"><span>${t.icon}</span><b>${t.name}</b><small>${t.desc}</small>${has ? '<em>in hand</em>' : ''}</div>`;
    }).join('');
    const body = `<b>Equipment trailer</b> — take one hand tool and carry it while you walk. Powered tools use their own tank; the rake is manual.` +
      `<div class="tools">${rows}</div>` +
      `<div class="fuel-note">⛽ Powered-tool tank: ${Math.ceil((this.toolFuel / this.toolFuelMax) * 100)}% · refills when you're at the trailer.</div>`;
    this.hud.dialog('🧰 Trailer', body, opts);
    this.phase = 'dialog';
    this.sfx.unlock();
  }

  /** Standing by the trailer tops the little tank up, so a swap never leaves you dry. */
  private toolTankTopUp(dt: number) {
    if (this.tool === 'rake' || this.toolFuel >= this.toolFuelMax) return;
    const near = Math.hypot(this.feet.x - this.trailer.x, this.feet.z - this.trailer.z);
    if (near > 7) return;
    this.toolFuel = Math.min(this.toolFuelMax, this.toolFuel + (this.toolFuelMax / 8) * dt);
  }

  /** Take a tool in hand (or put it away). */
  private pickTool(id: ToolId | null, quiet = false) {
    this.touchToolHeld = false;
    this.tool = id;
    // take the old tool off the hand itself: removing it from the scene would leave it parented to
    // the arm, so every swap stacked another model on the walker's hand
    if (this.toolModel) {
      this.toolModel.root.parent?.remove(this.toolModel.root);
      this.toolModel = null;
    }
    this.toolActive = false;
    if (!id) { this.walker.armR.rotation.set(0, 0, -0.08); }
    if (id) {
      // a tool handed to you always comes with a usable tank
      if (this.toolFuel <= 1) this.toolFuel = this.toolFuelMax;
      this.toolModel = buildTool(id);
      const arm = this.walker.armR;
      arm.add(this.toolModel.root);
      // out in front of the hand. The per-tool pose in poseTool() angles the working end at the job;
      // this is just where it hangs off the hand.
      this.toolModel.root.position.set(-0.1, -0.5, 0.14);
      this.toolModel.root.rotation.set(0.2, 0.3, 0.1);
      // poseTool() re-places it below, but keep a sane default in case a frame gets drawn first
      this.sfx.mount();
      if (!quiet) this.hud.toast(`${toolDef(id).icon} ${toolDef(id).name} in hand · ${toolDef(id).desc}`, 'good', 3200);
    } else if (!quiet) this.sfx.dismount();
    if (this.hud.overlayOpen) this.closeDialog();
  }

  get toolFuelMax() { return 60; }

  /**
   * The one line of guidance the player always has: what they can do right here, right now. This is
   * what makes the hand tools discoverable — standing with a blower and nothing to blow says so.
   */
  private updatePrompt() {
    // the tutorial card sits in the corner, so the prompt still has room to help
    if (this.hud.overlayOpen) { this.hud.prompt(null); return; }
    const f = this.feet;
    if (this.mounted === 'mower') {
      const mouth = this.rampMouth;
      const d = Math.hypot(this.mover.x - mouth.x, this.mover.z - mouth.z);
      const cell = this.cellAt(this.mover.x, this.mover.z);
      const owner = cell >= 0 ? this.world.owner[cell] : -1;
      const tooTall = owner >= 0 && this.needsWeedeater(owner);
      this.hud.prompt(
        tooTall ? '🌾 Too tall for the mower deck — park, hop off, and take the weed eater from the trailer'
        : this.atRamps() ? '🚜 <kbd>W</kbd> keep going — you\'re lined up with the ramps'
        : d < 9 ? '🪜 Back the trailer up here, then drive the mower up the ramps to load it'
        : null,
        tooTall ? 'warn' : this.atRamps() ? 'ok' : 'info',
      );
      return;
    }
    if (this.mounted === 'rig') { this.hud.prompt('🚚 <kbd>E</kbd> hop out · <kbd>L</kbd> ramps down', 'info'); return; }
    // on foot
    const nearTrailer = Math.hypot(f.x - this.trailer.x, f.z - this.trailer.z) < 4.5 ||
      Math.hypot(f.x - this.rigMover.x, f.z - this.rigMover.z) < 4.5;
    if (!this.tool) {
      this.hud.prompt(nearTrailer ? '🧰 <kbd>T</kbd> take a tool from the trailer' : null, nearTrailer ? 'ok' : 'info');
      return;
    }
    const have = this.toolTarget(this.tool, f.x, f.z);
    const low = this.tool !== 'rake' && this.toolFuel <= 1;
    if (low) this.hud.prompt('🛢️ This tool is out of fuel — top it up at the trailer', 'warn');
    else if (!have) this.hud.prompt(`${toolDef(this.tool).icon} ${toolDef(this.tool).name} · nothing in reach here`, 'warn');
    else this.hud.prompt(`${toolDef(this.tool).icon} Hold <kbd>F</kbd> to run the ${toolDef(this.tool).name.toLowerCase()}`, 'ok');
  }

  /**
   * Turn the walker toward the nearest valid target for the tool in hand (without taking over from
   * the stick: it only turns while you're not steering), and say so when there's nothing in reach.
   */
  private aimTool(dt: number) {
    const t = this.tool;
    if (!t) return;
    if (this.controls.read().m > 0.1) return;
    const f = this.feet;
    const want = this.toolTarget(t, f.x, f.z);
    if (want) f.yaw = lerpAngle(f.yaw, Math.atan2(want.x - f.x, want.z - f.z), Math.min(1, dt * 6));
  }

  /** The nearest thing a tool can work on, or null. Reach is a bit generous so it isn't fiddly. */
  private toolTarget(t: ToolId, x: number, z: number) {
    const R = toolDef(t).reach + (t === 'rake' ? 0.55 : 1.6);
    let best: { x: number; z: number } | null = null, bd = Infinity;
    if (t === 'trimmer') {
      for (const h of this.world.hedges) {
        if (!h.shaggy) continue;
        const b = h.box;
        const cx = clamp(x, b.minX, b.maxX), cz = clamp(z, b.minZ, b.maxZ);
        const d = Math.hypot(x - cx, z - cz);
        if (d < R && d < bd) { bd = d; best = { x: cx, z: cz }; }
      }
    } else if (t === 'blower') {
      for (const l of this.leaves.list) {
        if (!l.alive) continue;
        const d = Math.hypot(l.x - x, l.z - z);
        if (d < R && d < bd) { bd = d; best = { x: l.x, z: l.z }; }
      }
      const clipping = this.clippings.nearest(x, z, R);
      if (clipping) {
        const d = Math.hypot(clipping.x - x, clipping.z - z);
        if (d < bd) best = clipping;
      }
    } else if (t === 'rake') {
      best = this.clippings.nearest(x, z, R);
    } else {
      // Weed eater: the nearest uncut edging cell or tall overgrowth patch.
      const g0x = Math.floor((x - R - MIN_X) / CELL), g1x = Math.floor((x + R - MIN_X) / CELL);
      const g0z = Math.floor((z - R - MIN_Z) / CELL), g1z = Math.floor((z + R - MIN_Z) / CELL);
      for (let gz = Math.max(0, g0z); gz <= Math.min(GH - 1, g1z); gz++) for (let gx = Math.max(0, g0x); gx <= Math.min(GW - 1, g1x); gx++) {
        const c = gz * GW + gx, owner = this.world.owner[c];
        const tallPatch = this.world.kind[c] === K_LAWN && this.needsWeedeater(owner);
        if (owner < 0 || (!this.world.edge[c] && !tallPatch) || this.grass.isCut(c)) continue;
        const d = Math.hypot(cellX(c) - x, cellZ(c) - z);
        if (d < R && d < bd) { bd = d; best = { x: cellX(c), z: cellZ(c) }; }
      }
    }
    return best;
  }

  /** Hold a tool toward what you're working on; it does its one job in reach. */
  private useTool(dt: number) {
    const t = this.tool;
    const fuelled = t !== 'rake';
    if (!t || (fuelled && this.toolFuel <= 0)) { this.toolActive = false; return; }
    const def = toolDef(t);
    this.tutorialFire('tool');
    const f = this.feet;
    if (fuelled) this.toolFuel = Math.max(0, this.toolFuel - TOOL_BURN * dt);
    this.toolActive = true;
    if (def.action === 'leaves') {
      // A blower moves leaves out of reach for good: sweep anything under the nozzle off the world,
      // so clearing a driveway actually finishes that part of the job instead of just stirring it.
      const fx = Math.sin(f.yaw), fz = Math.cos(f.yaw);
      const nx = f.x + fx * def.reach * 0.8;
      const nz = f.z + fz * def.reach * 0.8;
      let gone = 0;
      for (const l of this.leaves.list) {
        if (!l.alive) continue;
        // in front of you, in a fat cone — walking the length of a drive clears all of it
        const dx = l.x - f.x, dz = l.z - f.z;
        const along = dx * fx + dz * fz;
        if (along < -0.8 || along > def.reach * 1.5) continue;
        if (Math.abs(dx * fz - dz * fx) > def.reach * 0.9) continue;
        l.alive = false;
        gone++;
        if (gone <= 3) this.clips.spawn(l.x, 0.2, l.z, Math.sin(f.yaw) * 7, 2.2, Math.cos(f.yaw) * 7, 0.85, 0.45, 0.15, 0.12, 0.5, 0, 30);
      }
      const n = this.leaves.gust(nx, nz, def.reach * 1.3, 1.6, 2.6);
      const clippingsGone = this.clippings.blow(f.x, f.z, fx, fz, def.reach * 1.5, def.reach * 0.9);
      if (gone > 0) this.blownToday += gone;
      if ((gone > 0 || n > 0 || clippingsGone > 0) && Math.random() < 0.4) this.sfx.leaf();
      return;
    }
    if (def.action === 'clippings') {
      const fx = Math.sin(f.yaw), fz = Math.cos(f.yaw);
      const gathered = this.clippings.rake(f.x + fx * 0.55, f.z + fz * 0.55, def.reach * 0.72);
      if (gathered > 0) {
        this.toolT -= dt;
        if (this.toolT <= 0) { this.toolT = 0.22; this.sfx.leaf(); }
      }
      return;
    }
    if (def.action === 'hedge') {
      for (const h of this.world.hedges) {
        if (!h.shaggy) continue;
        const b = h.box;
        const cx = clamp(f.x, b.minX, b.maxX), cz = clamp(f.z, b.minZ, b.maxZ);
        if (Math.hypot(f.x - cx, f.z - cz) > def.reach) continue;
        this.trim(h, true);
      }
      return;
    }
    // weed eater: brush the edges where grass creeps over the paving
    this.edgeCut(dt, def.reach);
  }

  /** Cut edging cells and any tall lawn patches in reach. */
  private edgeCut(dt: number, R: number) {
    const f = this.feet;
    const g0x = Math.floor((f.x - R - MIN_X) / CELL), g1x = Math.floor((f.x + R - MIN_X) / CELL);
    const g0z = Math.floor((f.z - R - MIN_Z) / CELL), g1z = Math.floor((f.z + R - MIN_Z) / CELL);
    let n = 0;
    for (let gz = Math.max(0, g0z); gz <= Math.min(GH - 1, g1z); gz++) for (let gx = Math.max(0, g0x); gx <= Math.min(GW - 1, g1x); gx++) {
      const c = gz * GW + gx;
      const owner = this.world.owner[c];
      const tallPatch = this.world.kind[c] === K_LAWN && this.needsWeedeater(owner);
      if (owner < 0 || (!this.world.edge[c] && !tallPatch) || this.grass.isCut(c)) continue;
      if (Math.hypot(cellX(c) - f.x, cellZ(c) - f.z) > R) continue;
      const cut = this.grass.cutCell(c, (Math.floor(cellX(c)) & 1) === 0);
      if (cut === 'edge') { this.lots[owner].edgeCut++; n++; }
      else if (cut === 'lawn') { this.lots[owner].cut++; n++; }
    }
    if (n > 0) {
      const fx = Math.sin(f.yaw), fz = Math.cos(f.yaw);
      for (let k = 0; k < Math.min(4, n * 2); k++) {
        this.clips.spawn(f.x + fx * 0.6, 0.25, f.z + fz * 0.6, (Math.random() - 0.5) * 2.5, 1.6 + Math.random() * 2, (Math.random() - 0.5) * 2.5, 0.36, 0.62, 0.22, 0.08, 0.8, 9);
      }
      this.toolT -= dt;
      if (this.toolT <= 0) { this.toolT = 0.09; this.sfx.chop(0.6); }
    }
  }

  /** Put the tool in the walker's hand and spin/shake the working part. */
  private poseTool(dt: number, t: number) {
    const tm = this.toolModel;
    if (!tm) return;
    tm.root.visible = true;
    const on = this.toolActive && (this.tool === 'rake' || this.toolFuel > 0);
    // the arm carries the tool: raised and steady when it runs, hanging low when it's off
    const arm = this.walker.armR;
    arm.rotation.x = -0.9 + (on ? 0 : 0.25);
    arm.rotation.z = -0.32;
    // a visible puff of exhaust at the tool itself, so "it's running" is obvious from the camera
    if (on) {
      this.puffT2 -= dt;
      if (this.puffT2 <= 0) {
        this.puffT2 = 0.07;
        const f = this.feet;
        const bx = f.x - Math.sin(f.yaw) * 0.3, bz = f.z - Math.cos(f.yaw) * 0.3;
        this.smoke.spawn(bx, 1.15, bz, (Math.random() - 0.5) * 0.5, 0.7 + Math.random() * 0.3, (Math.random() - 0.5) * 0.5,
          0.62, 0.62, 0.66, 0.28, 0.4, 0);
      }
    }
    // an empty tank sputters instead of spinning: tell the player why nothing is happening
    if (this.toolActive && this.tool !== 'rake' && !on && this.toolFuel <= 0) {
      this.toolT -= dt;
      if (this.toolT <= 0) {
        this.toolT = 1.6;
        this.sfx.sputter();
        this.hud.toast('🛢️ That tool is out of fuel — top it up at the trailer.', 'bad', 2400);
      }
    }
    if (this.tool === 'blower') {
      // the same trap as the weed eater: a negative x rotation tips the nozzle UP. Point it at the
      // paving, which is where the leaves are.
      tm.root.rotation.x = 0.55;
      tm.root.rotation.y = -0.1;
      tm.root.position.set(-0.08, -0.5, 0.12);
      if (on) tm.run.rotation.z += dt * 40;
      // dust blown out of the nozzle
      if (on && Math.random() < 0.5) {
        const f = this.feet;
        this.clips.spawn(f.x + Math.sin(f.yaw) * 1.1, 0.3, f.z + Math.cos(f.yaw) * 1.1, Math.sin(f.yaw) * 3, 1.1, Math.cos(f.yaw) * 3, 0.7, 0.62, 0.4, 0.24, 0.4, 9);
      }
    } else if (this.tool === 'rake') {
      tm.root.position.set(-0.08, -0.68, 0.08);
      tm.root.rotation.x = -0.12;
      tm.root.rotation.y = -0.18;
      if (on) tm.run.rotation.x = Math.sin(t * 7) * 0.16;
    } else if (this.tool === 'weedeater') {
      // The head has to sit on the grass. The shoulder is 1.3 m up but the arm hangs short of that
      // in model space, so the tool is dropped most of the way down the arm and tipped hard forward;
      // this puts the cutting end within a hand's width of the ground (checked in the harness).
      tm.root.position.set(-0.12, -0.86, -0.06);
      tm.root.rotation.x = 0.42 + Math.sin(t * 3) * 0.02;
      tm.root.rotation.y = -0.05;
      tm.root.rotation.z = 0.05;
      if (on) { tm.run.rotation.y += dt * 30; tm.root.position.x = -0.1 + Math.sin(t * 60) * 0.01; }
      if (on && Math.random() < 0.3) {
        const f = this.feet;
        this.clips.spawn(f.x + Math.sin(f.yaw) * 0.7, 0.15, f.z + Math.cos(f.yaw) * 0.7, (Math.random() - 0.5) * 2, 1.5, (Math.random() - 0.5) * 2, 0.4, 0.7, 0.3, 0.07, 0.55, 9);
      }
    } else if (this.tool === 'trimmer') {
      // a hedge trimmer works at hedge height, held level with the bar ahead of you
      tm.root.position.set(-0.06, -0.44, 0.16);
      tm.root.rotation.x = 0.08 + Math.sin(t * 8) * 0.02;
      tm.root.rotation.y = -0.2;
      if (on) tm.run.rotation.y = Math.sin(t * 40) * 0.12;
    }
  }

  /** Leaving the mower also means it can't cut: that's the trade for saving fuel. */
  private toggleBlades() {
    this.blades = !this.blades;
    this.tutorialFire('blades');
    this.sfx.blade(this.blades);
    if (this.blades) {
      this.popups.spawn('BLADES ON', this.mover.x, 1.9, this.mover.z, '#9dffb0', 0.9, 0.9);
    } else {
      this.popups.spawn('BLADES OFF', this.mover.x, 1.9, this.mover.z, '#ffd23a', 0.9, 0.9);
      if (!this.bladeHinted) {
        this.bladeHinted = true;
        this.hud.toast('🛑 Blades off: no cutting, but the engine burns less fuel. Press B to spin them up again.', 'info', 4200);
      }
    }
  }

  /** A gentle prompt when you wander up to the trailer on foot. */
  private trailerPrompt() {
    const near = Math.hypot(this.feet.x - this.trailer.x, this.feet.z - this.trailer.z) < 3.4 ||
      Math.hypot(this.feet.x - this.rigMover.x, this.feet.z - this.rigMover.z) < 3.6;
    if (!near) { this.trailerHinted = false; return; }
    if (this.trailerHinted) return;
    this.trailerHinted = true;
    this.hud.toast('🧰 Press T to take a tool from the trailer', 'info', 2600);
  }

  private cellAt(x: number, z: number) {
    const gx = Math.floor((x - MIN_X) / CELL), gz = Math.floor((z - MIN_Z) / CELL);
    return gx < 0 || gz < 0 || gx >= GW || gz >= GH ? -1 : gz * GW + gx;
  }

  /** Thick, persistent overgrowth is above the mower deck's safe cut height. */
  private needsWeedeater(lotId: number) {
    return !!this.lots[lotId]?.overgrown;
  }

  // ---------------------------------------------------------------- mowing
  /** Cut lawn and edge cells within `R` of (cx, cz); only lot `only` if given. Returns the count. */
  private cutDisc(cx: number, cz: number, R: number, light: boolean, only = -1) {
    let n = 0, heightTotal = 0;
    const g0x = Math.floor((cx - R - MIN_X) / CELL), g1x = Math.floor((cx + R - MIN_X) / CELL);
    const g0z = Math.floor((cz - R - MIN_Z) / CELL), g1z = Math.floor((cz + R - MIN_Z) / CELL);
    for (let gz = Math.max(0, g0z); gz <= Math.min(GH - 1, g1z); gz++) for (let gx = Math.max(0, g0x); gx <= Math.min(GW - 1, g1x); gx++) {
      const c = gz * GW + gx;
      const owner = this.world.owner[c];
      if (owner < 0 || (only >= 0 && owner !== only) || this.grass.isCut(c)) continue;
      if (this.needsWeedeater(owner) && this.world.kind[c] === K_LAWN) continue;
      if (this.world.kind[c] !== K_LAWN && !this.world.edge[c]) continue;
      if (Math.hypot(cellX(c) - cx, cellZ(c) - cz) > R) continue;
      const height = this.grass.heightAt(c);
      const k = this.grass.cutCell(c, light);
      if (k === 'lawn') { this.lots[owner].cut++; n++; heightTotal += height; }
      else if (k === 'edge') { this.lots[owner].edgeCut++; n++; heightTotal += height; }
    }
    return { count: n, heightTotal };
  }

  /** The spinning deck throws nearby leaves into the air; they tumble and land somewhere new. */
  private deckBlast(dt: number) {
    const m = this.mover;
    if (m.speed < 0.4) return;
    this.deckT -= dt;
    if (this.deckT > 0) return;
    this.deckT = 0.07;
    const n = this.leaves.gust(m.x, m.z, 2.1, 4.2 + m.speed * 0.5, 3.0 + m.speed * 0.45);
    if (n > 0) this.sfx.leaf();
  }

  private cutAround(dt: number) {
    const m = this.mover;
    const fx = Math.sin(m.yaw), fz = Math.cos(m.yaw);
    const light = Math.abs(m.vx) > Math.abs(m.vz) ? m.vx > 0 : m.vz < 0;
    const cut = this.cutDisc(m.x + fx * 0.15, m.z + fz * 0.15, this.deckR, light);
    const n = cut.count;
    this.clippingT = Math.max(0, this.clippingT - dt);
    if (n > 0) {
      const rx = Math.cos(m.yaw), rz = -Math.sin(m.yaw);
      const ox = m.x + rx * 1.15 + fx * 0.15, oz = m.z + rz * 1.15 + fz * 0.15;
      if (this.clippingT <= 0) {
        const cell = this.cellAt(m.x + fx * 0.4, m.z + fz * 0.4);
        const owner = cell >= 0 ? this.world.owner[cell] : -1;
        const averageHeight = cut.heightTotal / n;
        const basePieces = Math.min(6, Math.max(3, Math.ceil(n / 3)));
        const heightMultiplier = clamp(averageHeight / 0.7, 0.5, 2.2);
        const pieces = Math.min(12, Math.max(1, Math.round(basePieces * heightMultiplier)));
        this.clippings.eject(owner, ox, oz, rx * (1.5 + m.speed * 0.18) + fx * 0.25, rz * (1.5 + m.speed * 0.18) + fz * 0.25, pieces);
        this.clippingT = 0.12;
      }
      for (let k = 0; k < Math.min(6, n * 2); k++) {
        const s = 3 + Math.random() * 3.5, sh = 0.75 + Math.random() * 0.4;
        this.clips.spawn(ox, 0.3, oz, rx * s + m.vx * 0.5 + (Math.random() - 0.5) * 1.5, 1.5 + Math.random() * 2, rz * s + m.vz * 0.5 + (Math.random() - 0.5) * 1.5,
          0.36 * sh, 0.62 * sh, 0.22 * sh, 0.07 + Math.random() * 0.06, 0.9 + Math.random() * 0.5, 9);
      }
      this.chopT -= dt;
      if (this.chopT <= 0) { this.chopT = 0.05; this.sfx.chop(Math.min(1, n / 6)); }
    }
    return n;
  }

  private squashFlowers() {
    const m = this.active;
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      const c = this.cellAt(m.x + dx * 0.55, m.z + dz * 0.55);
      if (c < 0 || this.world.kind[c] !== K_BED) continue;
      if (!this.flowers.squash(c)) continue;
      const st = this.lots[this.world.owner[c]];
      st.flowers++;
      st.grumpy = Math.min(1, st.grumpy + 0.03);
      this.sfx.crunch();
      this.cam.addTrauma(0.08);
      this.popups.spawn(this.isActive(st) ? '−$3' : 'oops!', cellX(c), 1, cellZ(c), '#ff8a7a', 0.8, 0.8);
      for (let k = 0; k < 5; k++) this.clips.spawn(cellX(c), 0.3, cellZ(c), (Math.random() - 0.5) * 3, 2 + Math.random() * 2, (Math.random() - 0.5) * 3, 1, 0.45, 0.65, 0.09, 0.7, 9);
    }
  }

  private vacuumLeaves(dt: number) {
    const m = this.mover, R = this.vacR;
    for (const l of this.leaves.list) {
      if (!l.alive) continue;
      const dx = m.x - l.x, dz = m.z - l.z;
      if (Math.abs(dx) > R * 2 || Math.abs(dz) > R * 2) continue;
      const d = Math.hypot(dx, dz);
      if (d > R * 1.9) continue;
      if (d < R * 0.6) {
        l.alive = false;
        this.clips.spawn(l.x, 0.1, l.z, dx * 2, 1.5, dz * 2, 0.85, 0.45, 0.15, 0.1, 0.35, 0, 30);
        this.leafT -= 1;
        if (this.leafT <= 0) { this.leafT = 3; this.sfx.leaf(); }
        continue;
      }
      const pull = (R * 1.9 - d) * 7 * dt;
      l.x += (dx / d) * Math.min(d, pull);
      l.z += (dz / d) * Math.min(d, pull);
      l.rot += dt * 8;
    }
  }

  /** Brushing along a shaggy hedge trims it. */
  private trimHedges() {
    const m = this.mover;
    for (const h of this.world.hedges) {
      if (!h.shaggy) continue;
      const b = h.box;
      if (m.x < b.minX - 2 || m.x > b.maxX + 2 || m.z < b.minZ - 2 || m.z > b.maxZ + 2) continue;
      const cx = clamp(m.x, b.minX, b.maxX), cz = clamp(m.z, b.minZ, b.maxZ);
      if (Math.hypot(m.x - cx, m.z - cz) > m.o.radius + 0.3) continue;
      this.trim(h, true);
    }
  }

  private trim(h: Hedge, fx: boolean) {
    h.shaggy = false;
    h.regrow = 5 + Math.floor(Math.random() * 3);
    h.tufts.visible = false;
    if (!fx) return;
    const b = h.box, x = (b.minX + b.maxX) / 2, z = (b.minZ + b.maxZ) / 2;
    this.sfx.trim();
    for (let k = 0; k < 14; k++) this.clips.spawn(x + (Math.random() - 0.5) * 0.6, 1.2 + Math.random() * 0.3, z + (Math.random() - 0.5) * 2, (Math.random() - 0.5) * 4, 1 + Math.random() * 2, (Math.random() - 0.5) * 4, 0.3, 0.55, 0.2, 0.1, 0.8, 9);
  }

  // ---------------------------------------------------------------- crew and rival
  private updateNpcs(dt: number, t: number) {
    // crew: each free helper takes the nearest booked lawn nobody is working on
    for (let i = 0; i < this.crew.length; i++) {
      const c = this.crew[i];
      if (c.lot < 0 && this.hour < DAY_END - 0.75) this.assignCrew(i);
      this.npcStep(c.npc, dt, t);
    }
    this.npcStep(this.rival.npc, dt, t);
    // nobody drives through anybody
    const all = [this.active, ...this.crew.map((c) => c.npc.mover), this.rival.npc.mover];
    this.npcBumpCd -= dt;
    for (let a = 0; a < all.length; a++) for (let b = a + 1; b < all.length; b++) {
      const imp = separate(all[a], all[b]);
      if (a === 0 && imp > 2.5 && this.npcBumpCd <= 0) {
        this.npcBumpCd = 0.6;
        this.bump(imp, all[b].x - all[0].x, all[b].z - all[0].z);
        const isRival = all[b] === this.rival.npc.mover;
        this.popups.spawn(isRival ? 'HEY! 😠' : 'Easy, boss!', all[b].x, 2, all[b].z, isRival ? '#7fb2ff' : '#9dffb0', 1, 1);
        if (isRival) this.sfx.horn();
      }
    }
  }

  private npcStep(npc: Npc, dt: number, t: number) {
    npc.update(dt, this.world, t);
    const lot = npc.mowLot;
    if (lot < 0) return;
    const m = npc.mover;
    const light = Math.abs(m.vx) > Math.abs(m.vz) ? m.vx > 0 : m.vz < 0;
    const fx = Math.sin(m.yaw), fz = Math.cos(m.yaw), rx = Math.cos(m.yaw), rz = -Math.sin(m.yaw);
    const cut = this.cutDisc(m.x + fx * 0.15, m.z + fz * 0.15, 0.95, light, lot);
    const n = cut.count;
    if (n > 0 && Math.random() < 0.16) {
      const pieces = clamp(Math.round((cut.heightTotal / n) * 1.5), 1, 4);
      this.clippings.eject(lot, m.x + rx * 1.05, m.z + rz * 1.05, rx * 1.7 + fx * 0.2, rz * 1.7 + fz * 0.2, pieces);
    }
    if (n > 0 && Math.random() < 0.5) {
      const rx = Math.cos(m.yaw), rz = -Math.sin(m.yaw);
      this.clips.spawn(m.x + rx * 1.1, 0.3, m.z + rz * 1.1, rx * 4, 2, rz * 4, 0.33, 0.58, 0.2, 0.08, 0.8, 9);
    }
  }

  private assignCrew(i: number) {
    const c = this.crew[i], m = c.npc.mover;
    let best = -1, bestD = Infinity;
    this.world.lots.forEach((lot, k) => {
      const st = this.lots[k];
      if (st.status !== 'client' || !this.isActive(st) || st.crew >= 0 || !this.open(lot)) return;
      if (st.cut / lot.lawnCells.length > 0.25) return; // you've started it yourself
      const d = Math.hypot(lot.centre.x - m.x, lot.centre.z - m.z);
      if (d < bestD) { bestD = d; best = k; }
    });
    if (best < 0) {
      if (!c.npc.busy && Math.hypot(m.x - i * 3, m.z - 1.6) > 3) c.npc.go([...this.exitWps(m.x, m.z), { x: i * 3, z: 1.6 }]);
      return;
    }
    const lot = this.world.lots[best];
    c.lot = best;
    this.lots[best].crew = i;
    const exit = this.exitWps(m.x, m.z);
    const from = exit.length ? exit[exit.length - 1] : { x: m.x, z: m.z };
    c.npc.go([...exit, ...routeTo(from.x, from.z, lot), ...mowPlan(lot)], () => this.crewFinished(i, best));
  }

  /** Waypoints to get out of whatever yard (x, z) is in. */
  private exitWps(x: number, z: number) {
    const c = this.cellAt(x, z);
    const o = c >= 0 ? this.world.owner[c] : -1;
    return o >= 0 && Math.abs(z - this.world.lots[o].zc) > 6 ? leaveLot(x, z, this.world.lots[o]) : [];
  }

  private crewFinished(i: number, k: number) {
    const c = this.crew[i];
    c.lot = -1;
    const st = this.lots[k];
    st.crew = -1;
    if (this.isActive(st)) this.completeVisit(this.world.lots[k], i);
  }

  /** Morning: the rival may set off to sign one of your prospects. You can race them to the door. */
  private sendRival() {
    if (!this.rival.active || Math.random() > Math.min(0.8, 0.3 + this.day * 0.04)) return;
    const pool = this.world.lots.filter((l) => this.open(l) && this.lots[l.id].status === 'prospect');
    if (!pool.length) return;
    const lot = pool[Math.floor(Math.random() * pool.length)];
    this.rival.target = lot.id;
    const npc = this.rival.npc;
    npc.go(routeTo(npc.mover.x, npc.mover.z, lot), () => this.rivalArrives(lot));
    setTimeout(() => {
      if (this.phase === 'play') this.hud.toast(`🚩 ${RIVAL}'s mower is heading for #${lot.number} ${this.world.streets[lot.street].name}. Beat them to the door!`, 'bad', 4200);
    }, 4400);
  }

  private rivalArrives(lot: Lot) {
    const st = this.lots[lot.id];
    const npc = this.rival.npc;
    const home = () => {
      const exit = leaveLot(npc.mover.x, npc.mover.z, lot);
      npc.go([...exit, { x: CROSS_MID, z: lot.zc + 1.6 }, { x: CROSS_MID, z: RIVAL_HOME.z }, RIVAL_HOME]);
    };
    this.rival.target = -1;
    if (st.status === 'prospect' || st.status === 'declined') {
      st.status = 'rival';
      st.rivalDays = 6 + Math.floor(Math.random() * 5);
      this.sfx.rejected();
      this.hud.toast(`🚩 ${RIVAL} signed #${lot.number} ${cap(lot.owner)} for ${st.rivalDays} days`, 'bad', 3600);
      this.notes.push(`🚩 Lost #${lot.number} to ${RIVAL}.`);
      npc.go(mowPlan(lot), home);
    } else {
      if (st.status === 'job' || st.status === 'client') this.hud.toast(`😎 You beat ${RIVAL} to #${lot.number}!`, 'good');
      home();
    }
  }

  // ---------------------------------------------------------------- fuel
  /**
   * The machine whose tank you're filling. On foot that's the mower (or the rig if the mower is
   * strapped to it) — not wherever you happen to be standing.
   */
  private fuelAnchor() {
    if (this.mounted === 'rig') return this.rigMover;
    if (this.mounted === 'mower') return this.mover;
    return this.mowerLoaded ? this.rigMover : this.mowerPark;
  }

  private nearestPump() {
    let best = this.world.streets[0].pump, bd = Infinity;
    const p = this.fuelAnchor();
    for (const s of this.world.streets) {
      if (!s.unlocked) continue;
      const d = Math.hypot(p.x - s.pump.x, p.z - s.pump.z);
      if (d < bd) { bd = d; best = s.pump; }
    }
    return { pump: best, d: bd };
  }

  /**
   * Fuel burn. Idling sips, driving costs more, the blades cost extra, and mowing in long grass
   * costs a little more again. Walking to the door with the mower parked and the blades off is by
   * far the cheapest way to get around.
   */
  private updateFuel(dt: number, frac: number, cutNow: number) {
    if (this.mounted === 'rig') {
      // the truck has a big lazy engine: driving costs a little, idling costs almost nothing
      this.fuel -= (BURN.rigIdle + frac * (this.boost ? BURN.rigBoost : BURN.rigDrive)) * dt;
    } else if (this.mounted === 'mower') {
      let burn = BURN.idle + frac * (this.boost ? BURN.boost : BURN.drive);
      if (this.blades) burn += BURN.blades + (cutNow ? BURN.cut : 0);
      this.fuel -= burn * dt;
    } else if (this.blades) {
      // parked with the blades spinning: the deck keeps draining
      this.fuel -= BURN.blades * dt;
    }
    this.fuel = Math.max(0, this.fuel);
    this.refueling = false;
    this.pourUpdate(dt);

    const { pump, d } = this.nearestPump();
    if (d < PUMP_R && this.fuel < this.fuelMax - 0.05) {
      if (this.money <= 0.01) {
        if (!this.pumpHinted) { this.pumpHinted = true; this.hud.toast('No money for gas! Mow a lawn first.', 'bad'); }
      } else {
        let add = Math.min(this.fuelMax - this.fuel, 40 * dt);
        if (add * FUEL_PRICE > this.money) add = this.money / FUEL_PRICE;
        this.fuel += add;
        this.money -= add * FUEL_PRICE;
        this.refueling = true;
        this.glugT -= dt;
        if (this.glugT <= 0) { this.glugT = 0.14; this.sfx.glug(); }
        if (Math.random() < 0.3) this.sparks.spawn(pump.x + (Math.random() - 0.5), 0.6, pump.z + (Math.random() - 0.5), 0, 1.5, 0, 1, 0.82, 0.25, 0.14, 0.5, 0);
      }
    } else this.pumpHinted = false;
    const f = this.fuel / this.fuelMax;
    if (f < 0.2 && !this.fuelWarned) {
      this.fuelWarned = true;
      this.sfx.deny();
      if (this.canFuel > 0.5) this.hud.toast('⛽ Low on gas! Park up and press G to use the spare fuel on your trailer, or head to a pump.', 'bad', 4200);
      else this.hud.toast('⛽ Low on gas! Head to a pump (west end of each street)', 'bad');
    }
    if (f > 0.5) this.fuelWarned = false;
    // a dry tank with a can in the back isn't the end of the day any more
    if (this.fuel <= 0 && (this.canFuel > 0.5 || this.mounted === null)) {
      this.fuel = 0;
      if (!this.canHinted) {
        this.canHinted = true;
        this.sfx.sputter();
        this.sfx.drone(0, 0);
        this.hud.toast('🛢️ Out of gas — but you have the spare can. Press G to pour it in!', 'bad', 5000);
      }
      if (this.mounted !== null) { const a = this.active; a.vx *= 1 - 6 * dt; a.vz *= 1 - 6 * dt; }
      return;
    }
    if (this.fuel <= 0) {
      this.fuel = 0;
      this.phase = 'tow';
      this.towT = 2.4;
      this.sfx.sputter();
      this.sfx.drone(0, 0);
      this.hud.toast(`⛽ Out of gas! Towing you to the nearest pump (−$${TOW_FEE})`, 'bad', 3000);
    }
  }

  /** G: pour the spare can into the tank (takes a moment, and only works parked). */
  private startPour() {
    if (this.phase !== 'play') return;
    if (this.pouring > 0) return;
    if (this.canFuel <= 0.5) { this.hud.toast('The spare can is empty. Fill it at a pump by parking next to one.', 'bad', 2600); return; }
    if (this.fuel >= this.fuelMax - 1) { this.hud.toast('The tank is already full.', 'info', 1800); return; }
    if (this.active.speed > 1.2) { this.hud.toast('Stop before pouring fuel — you need a steady hand.', 'info', 1800); return; }
    // you can top up the mower you're sitting on, the truck, or a mower you walked back to
    const rig = this.mounted === 'rig';
    const near = this.mounted === 'mower' || rig ||
      Math.hypot(this.feet.x - this.mowerPark.x, this.feet.z - this.mowerPark.z) <= 2.4 ||
      (this.mowerLoaded ? Math.hypot(this.feet.x - this.rigMover.x, this.feet.z - this.rigMover.z) : Infinity) <= 3.2;
    if (!near) {
      this.hud.toast('Walk back to your mower or trailer to use the spare fuel.', 'info', 2200);
      return;
    }
    this.pouring = CAN_POUR_TIME;
    this.sfx.pour();
    const p = this.active;
    this.popups.spawn('pouring…', p.x, 1.9, p.z, '#ffd23a', 0.9, 1.2);
  }

  private pourUpdate(dt: number) {
    if (this.pouring <= 0) return;
    this.pouring -= dt;
    const room = this.fuelMax - this.fuel;
    const move = Math.min(room, this.canFuel, (this.fuelMax / CAN_POUR_TIME) * dt * 0.55);
    this.fuel += move;
    this.canFuel -= move;
    this.glugT -= dt;
    if (this.glugT <= 0) {
      this.glugT = 0.12;
      this.sfx.glug();
      this.sparks.spawn(this.mover.x + (Math.random() - 0.5) * 0.5, 0.9, this.mover.z + (Math.random() - 0.5) * 0.5, 0, 1.2, 0, 1, 0.85, 0.35, 0.12, 0.4, 0);
    }
    if (Math.random() < 0.5) {
      const p = this.model.pipeTip;
      this.sparks.spawn(this.mover.x + p.x * 0.4, 1.05, this.mover.z + 0.2, (Math.random() - 0.5) * 0.4, -2.5, (Math.random() - 0.5) * 0.4, 1, 0.8, 0.25, 0.1, 0.35, 9);
    }
    if (this.pouring <= 0 || room - move <= 0.02 || this.canFuel <= 0.02) {
      this.pouring = 0;
      if (this.canFuel <= 0.5) this.canFuel = 0;
      this.canHinted = false;
      this.sfx.cash();
      this.hud.toast(this.canFuel > 0.5 ? '🛢️ Topped up. Still some left in the can.' : '🛢️ Spare can empty — fill it up at a pump.', 'good', 2600);
    }
  }

  /** At a pump with the can empty and the tank full, the can refills for free as part of the stop. */
  private refillCanAtPump(dt: number) {
    const { d } = this.nearestPump();
    if (d >= PUMP_R) return;
    if (this.canFuel >= this.fuelMax * CAN_FRACTION - 0.5) return;
    this.canFuel = Math.min(this.fuelMax * CAN_FRACTION, this.canFuel + (this.fuelMax * CAN_FRACTION) / 6 * dt);
  }

  private updateTow(dt: number) {
    const m = this.mover;
    m.vx *= 1 - 3 * dt; m.vz *= 1 - 3 * dt;
    m.integrate(dt, this.world);
    this.cam.update(dt, m.x, m.z, m.vx, m.vz);
    this.towT -= dt;
    if (this.towT > 0) return;
    this.money = Math.max(0, this.money - TOW_FEE);
    this.fuel = this.fuelMax * 0.3;
    const { pump } = this.nearestPump();
    if (!this.riding) {
      // on foot with an empty can: they tow the mower in, and you climb on
      this.mounted = 'mower';
    }
    if (this.mounted === 'rig') {
      this.parkRigAt(pump.x + 0.2, pump.z + 4, Math.PI / 2);
      this.cam.snap(this.rigMover.x, this.rigMover.z, this.rigMover.yaw);
    } else {
      m.place(pump.x + 0.2, pump.z, Math.PI / 2);
      this.mowerPark = { x: m.x, z: m.z, yaw: m.yaw };
      this.cam.snap(m.x, m.z, m.yaw);
    }
    this.squash.jump(3);
    this.phase = 'play';
  }

  private placeAtPump() {
    this.mounted = 'mower';
    this.blades = true;
    this.pouring = 0;
    this.mover.place(PUMP.x + 0.2, PUMP.z, Math.PI / 2);
    this.mowerPark = { x: this.mover.x, z: this.mover.z, yaw: this.mover.yaw };
    this.feet.place(this.mover.x, this.mover.z, Math.PI / 2);
  }

  // ---------------------------------------------------------------- knocking and bookings
  private checkKnock() {
    const m = this.active;
    // A mower can nose up to the step; on foot you stop against the wall itself, so the walker needs
    // a slightly bigger zone or the house box would always hold it just out of reach.
    const R = this.riding ? 1.15 : 1.7;
    let inZone = -1;
    for (const lot of this.world.lots) if (Math.abs(m.x - lot.door.x) < R + 1 && Math.abs(m.z - lot.door.z) < R + 1 && Math.hypot(m.x - lot.door.x, m.z - lot.door.z) < R) inZone = lot.id;
    if (inZone < 0) { this.knockLock = -1; return; }
    if (this.knockLock === inZone) return;
    this.knockLock = inZone;
    this.knock(this.world.lots[inZone]);
  }

  private knock(lot: Lot) {
    const st = this.lots[lot.id];
    const who = cap(lot.owner);
    if (st.status === 'job') { this.hud.toast(`${who}: "Well? The lawn won't mow itself!"`); return; }
    if (st.status === 'client') {
      if (!st.days.includes(this.weekday)) this.hud.toast(`${who}: "You're not booked today, dear. See you ${dayList(st.days)}!"`);
      else this.hud.toast(st.doneToday ? `${who}: "Looks great, see you ${dayList(st.days)}!"` : `${who}: "There's my lawn crew! The usual, please."`, st.doneToday ? 'good' : 'info');
      return;
    }
    if (st.status === 'rival') { this.hud.toast(`${who}: "Sorry, we signed with ${RIVAL}. Try again in ${st.rivalDays} day${st.rivalDays > 1 ? 's' : ''}."`, 'bad'); return; }
    // somebody who said no this morning gets one more go in the afternoon, for a price
    if (st.status === 'declined') {
      if (st.tries > 0 && this.hour < DAY_END - 1.25) {
        this.sfx.knock();
        this.phase = 'dialog';
        this.openPitch(lot);
        return;
      }
      this.hud.toast(`No answer at #${lot.number}. They already said no today.`);
      return;
    }
    this.sfx.knock();
    this.phase = 'dialog';
    if (this.hour > DAY_END - 1.25) {
      this.hud.dialog(`#${lot.number} · ${who}`, '"Bit late in the day for that, isn\'t it? Come back tomorrow."', [
        { label: 'OK', key: '⏎', primary: true, onPick: () => this.closeDialog() },
      ]);
      return;
    }
    this.openPitch(lot);
  }

  /** The pitch card: full price, a discount, or a haggle. */
  private openPitch(lot: Lot) {
    const st = this.lots[lot.id];
    if (st.status === 'prospect') { st.tries = 0; st.asked = 0; st.offer = null; }
    const who = cap(lot.owner);
    const offer = st.offer ??= this.makeOffer(lot);
    const due = this.dueTime(lot, offer.services);
    const svc = ['🌱 mow', st.overgrown && '🌾 tall grass · weed eater only', offer.services.sweep && '🍂 clear leaves', offer.services.edge && '📏 edge the paths', offer.services.hedge && '✂️ trim hedges'].filter(Boolean).join(' · ');
    const load = offer.days.map((d) => {
      const n = this.lots.filter((l) => l.status === 'client' && l.days.includes(d)).length;
      return `${WEEKDAYS[d]} <small>(${n} booked)</small>`;
    }).join(', ');
    const mood = st.grumpy > 0.6 ? 'They look grumpy.' : st.grumpy < 0.25 ? 'They seem friendly.' : 'They look busy.';
    const sample = st.cut / Math.max(1, lot.lawnCells.length) > 0.5;
    const again = st.tries > 0;
    const body = `<i>*knock knock*</i> ${who} opens the door. ${mood}` +
      (again ? '<br><i>"You again? Fine — what is it?"</i>' : '') +
      (sample ? '<br>"Oh! Did you already do half my lawn?"' : '') +
      `<div class="offer"><div><b>📅 ${offer.days.length}× a week:</b> ${load}</div><div><b>Each visit:</b> ${svc}</div>` +
      `<div><b>Trial visit:</b> ${this.difficulty === 'easy' ? 'no deadline — take the time you need' : `today, done by ${fmtHour(due)}`}</div>` +
      (again ? '<div class="haggle">They are already fed up. Haggle too often and they will show you the door.</div>' : '') + '</div>';
    const opts: DialogOption[] = [];
    const base = this.odds(st, true);
    const cheap = Math.round(offer.price * 0.75);
    const disc = this.odds(st, false);
    opts.push({ label: `Pitch $${offer.price}/visit`, sub: `${Math.round(base * 100)}% chance`, key: '1', primary: true, onPick: () => this.pitch(lot, offer, offer.price, base, due) });
    opts.push({ label: `Discount $${cheap}/visit`, sub: `${Math.round(disc * 100)}% chance`, key: '2', onPick: () => this.pitch(lot, offer, cheap, disc, due) });
    // once they've turned you down, you can keep pushing on price or on what the job includes
    if (st.tries > 0) {
      const less: (Offer & { blurb: string }) | null = this.cheaperJob(offer);
      if (less) {
        opts.push({
          label: `Haggle: $${less.price} for less`, sub: less.blurb, key: '3', onPick: () => this.haggle(lot, less, due),
        });
      }
      opts.push({ label: 'Sweeten the deal (+$10)', sub: `raise the odds, ${'$'}10 off the first visit`, key: '4', onPick: () => this.sweeten(lot) });
      opts.push({ label: 'Try again for full price', sub: `${Math.round(base * 100)}% chance`, key: '5', onPick: () => this.pitch(lot, offer, offer.price, base, due) });
    }
    opts.push({ label: again ? 'Give up' : 'Leave', key: 'Esc', onPick: () => this.retreat(lot) });
    this.hud.dialog(`#${lot.number} ${this.world.streets[lot.street].name} · ${who}`, body, opts);
  }

  /** Odds of a yes. `full` uses the asking price; otherwise the discounted one. */
  private odds(st: LotState, full: boolean) {
    const sample = st.cut > 0;
    const rookie = this.regulars ? 0 : 0.15;
    const base = clamp(0.4 + rookie + (this.rep - 3) * 0.12 - st.grumpy * 0.3 + (sample ? 0.25 : 0), 0.05, 0.95);
    return full ? base : clamp(base + 0.25, 0.05, 0.97);
  }

  /** A cheaper version of the same job: drop a service or a weekly visit. Null if there's nothing to drop. */
  private cheaperJob(offer: Offer): (Offer & { blurb: string; key: string }) | null {
    const drops: string[] = [];
    if (offer.services.hedge) drops.push('hedge');
    if (offer.services.edge) drops.push('edge');
    if (offer.services.sweep) drops.push('sweep');
    if (offer.days.length > 1) drops.push('visit');
    if (!drops.length) return null;
    const what = drops[0];
    const services = { ...offer.services };
    let days = offer.days;
    let price = offer.price;
    if (what === 'visit') { days = offer.days.slice(0, offer.days.length - 1); price = Math.round(price * 0.72); }
    else {
      (services as unknown as Record<string, boolean>)[what] = false;
      price = Math.round(price - (what === 'hedge' ? 12 : what === 'edge' ? 9 : 10));
    }
    const blurb = what === 'visit' ? `${days.length}× a week instead of ${offer.days.length}` : `no ${what === 'sweep' ? 'leaf clearing' : what === 'edge' ? 'edging' : 'hedge trimming'}`;
    return { price, days, services, blurb, key: what };
  }

  private haggle(lot: Lot, less: Offer & { blurb: string }, due: number) {
    const st = this.lots[lot.id];
    // dropping the price of the *whole* job reads as a real concession
    const chance = clamp(0.55 + (this.rep - 3) * 0.08 - st.grumpy * 0.15, 0.25, 0.92);
    if (Math.random() < chance) {
      this.sign(lot, less, less.price, due);
      this.hud.toast(`🤝 They took the smaller job: $${less.price}/visit, ${less.blurb}`, 'good', 4200);
    } else this.turnedDown(lot, 'haggle');
  }

  private sweeten(lot: Lot) {
    const st = this.lots[lot.id];
    if (this.money < 10) { this.sfx.deny(); this.hud.toast("You haven't got $10 to spare.", 'bad', 1800); return; }
    this.money -= 10;
    st.grumpy = Math.max(0, st.grumpy - 0.35);
    st.sweetened = true;
    this.sfx.hmm();
    this.closeDialog();
    this.hud.toast('🍪 You offer to waive the first visit. They soften a little.', 'info', 2400);
    setTimeout(() => {
      if (this.phase !== 'play' || st.status === 'client' || st.status === 'job') return;
      st.status = 'prospect';
      st.tries = Math.max(1, st.tries); // keeps the haggle options on the card
      this.phase = 'dialog';
      this.openPitch(lot);
    }, 900);
  }

  private retreat(lot: Lot) {
    const st = this.lots[lot.id];
    if (st.tries > 0) st.status = 'declined';
    this.closeDialog();
  }

  /** They said no. Remember it so the next knock can haggle, and close the door after too many tries. */
  private turnedDown(lot: Lot, why: 'pitch' | 'haggle') {
    const st = this.lots[lot.id];
    st.tries++;
    st.grumpy = Math.min(1, st.grumpy + (why === 'haggle' ? 0.18 : 0.08));
    st.status = 'declined';
    this.sfx.rejected();
    this.closeDialog();
    const line = st.tries >= 3
      ? '"That\'s enough now. Goodbye." *door closes firmly*'
      : why === 'haggle'
        ? '"That is still too rich for my blood. Come back with a better offer."'
        : NO_THANKS[Math.floor(Math.random() * NO_THANKS.length)];
    this.hud.toast(`🚪 ${cap(lot.owner)}: ${line}`, 'bad', 3600);
    if (st.tries < 3) setTimeout(() => this.hud.toast('💬 Knock again to haggle — offer less, or drop a service.', 'info', 3400), 1400);
    else { st.grumpy = 1; this.rep = clamp(this.rep - 0.1, 0, 5); }
  }

  /** What this owner wants: how often, which weekdays, which services, and the going rate. */
  private makeOffer(lot: Lot): Offer {
    const r = Math.random();
    const freq = r < 0.45 ? 1 : r < 0.85 ? 2 : 3;
    const s = Math.floor(Math.random() * 7);
    const days = (freq === 1 ? [s] : freq === 2 ? [s, (s + 3 + Math.floor(Math.random() * 2)) % 7] : [s, (s + 2) % 7, (s + 4) % 7]).sort((a, b) => a - b);
    const services: Services = { sweep: Math.random() < 0.5, edge: Math.random() < 0.45, hedge: Math.random() < 0.4 };
    const area = lot.lawnCells.length * CELL * CELL;
    const raw = 8 + area * 0.075 + (services.sweep ? 9 : 0) + (services.edge ? lot.edgeCells.length * 0.06 : 0) + (services.hedge ? 10 : 0);
    const overgrowthPremium = this.lots[lot.id].overgrown ? 3 : 1;
    const price = Math.round(raw * overgrowthPremium * (0.85 + this.rep * 0.05) * (freq === 3 ? 0.9 : 1));
    return { price, days, services };
  }

  private dueTime(lot: Lot, sv: Services) {
    if (this.difficulty === 'easy') return DAY_END;
    const area = lot.lawnCells.length * CELL * CELL;
    const extra = (sv.sweep ? 0.3 : 0) + (sv.edge ? 0.4 : 0) + (sv.hedge ? 0.4 : 0);
    const hours = this.difficulty === 'hard' ? 1.25 + area / 360 + extra : 2 + area / 250 + extra;
    return Math.min(DAY_END, Math.ceil((this.hour + hours) * 2) / 2);
  }

  private pitch(lot: Lot, offer: Offer, price: number, chance: number, due: number) {
    if (Math.random() < chance) this.sign(lot, offer, price, due);
    else this.turnedDown(lot, 'pitch');
  }

  /** Sign them up: the trial visit today, then the regular bookings. */
  private sign(lot: Lot, offer: Offer, price: number, due: number) {
    const st = this.lots[lot.id];
    this.closeDialog();
    st.status = 'job';
    st.pay = price;
    st.deadline = due;
    st.days = offer.days;
    st.services = offer.services;
    st.strikes = 0;
    st.good = 0;
    st.tries = 0;
    this.sfx.hired();
    this.squash.jump(3.5);
    const m = this.mover;
    this.sparks.burst(m.x, 1, m.z, 20, 4, 0.4, 1, 0.5, 0.25, 0.7, 6);
    this.hud.toast(`🤝 Hired! Trial visit by ${fmtHour(due)}, then every ${dayList(offer.days)} for $${price}`, 'good', 4200);
  }

  private closeDialog() {
    this.hud.close();
    this.phase = 'play';
    this.engine.resetClock();
  }

  private clippingThreshold(lot: Lot) { return Math.max(Clippings.CLEANUP_MIN, Math.floor(lot.lawnCells.length * 0.08)); }

  private remaining(lot: Lot) {
    const st = this.lots[lot.id];
    const clippings = this.clippings.left(lot.id);
    return {
      lawn: st.cut / lot.lawnCells.length,
      leaves: st.services.sweep ? this.leaves.left(lot.id) : null,
      edge: st.services.edge ? (lot.edgeCells.length ? st.edgeCut / lot.edgeCells.length : 1) : null,
      hedges: st.services.hedge ? lot.hedges.filter((h) => h.shaggy).length : null,
      clippings: clippings >= this.clippingThreshold(lot) ? clippings : null,
    };
  }

  private checkJobs() {
    this.world.lots.forEach((lot, i) => {
      const st = this.lots[i];
      if (!this.isActive(st)) return;
      if (this.difficulty !== 'easy' && st.status === 'job' && this.hour > st.deadline) {
        st.status = 'declined';
        st.grumpy = Math.min(1, st.grumpy + 0.2);
        this.rep = clamp(this.rep - 0.4, 0, 5);
        this.sfx.rejected();
        this.hud.toast(`⌛ Too late! ${cap(lot.owner)} at #${lot.number} cancelled the trial`, 'bad', 3400);
        this.notes.push(`⌛ Missed the trial deadline at #${lot.number}.`);
        return;
      }
      if (st.crew >= 0) return; // crew are on it
      const r = this.remaining(lot);
      if (r.lawn >= 0.95 && (r.leaves === null || r.leaves <= 1) && (r.edge === null || r.edge >= 0.9) && (r.hedges === null || r.hedges === 0) && r.clippings === null) this.completeVisit(lot, -1);
    });
  }

  /** A visit is finished, by you (crew = -1) or a crew member: tidy up, get paid, update the books. */
  private completeVisit(lot: Lot, crew: number) {
    const st = this.lots[lot.id];
    let k = 0;
    for (const c of [...lot.lawnCells, ...lot.edgeCells]) {
      const r = this.grass.cutCell(c, (Math.floor(cellX(c)) & 1) === 0);
      if (r === 'lawn') st.cut++; else if (r === 'edge') st.edgeCut++;
      if (r && crew < 0 && k++ % 4 === 0) this.sparks.spawn(cellX(c), 0.2, cellZ(c), 0, 1.5 + Math.random() * 2, 0, 1, 0.9, 0.4, 0.18, 0.8, -0.5);
    }
    if (st.services.sweep || crew >= 0) for (const l of this.leaves.list) if (l.lot === lot.id) l.alive = false;
    if (crew >= 0) this.clippings.clearLot(lot.id);
    if (st.services.hedge) for (const h of lot.hedges) if (h.shaggy) this.trim(h, false);
    st.crew = -1;
    const byYou = crew < 0;
    const early = this.difficulty === 'easy' || this.hour <= st.deadline - (st.status === 'job' ? 1 : 4);
    const tip = byYou && early ? Math.round(st.pay * 0.2) : 0;
    const damage = st.flowers * 3 + (st.gnome ? 10 : 0);
    const total = Math.max(0, st.pay + tip - damage);
    const rating = byYou ? clamp(5 - Math.min(2, st.flowers * 0.25) - (st.gnome ? 1 : 0) - (early ? 0 : 0.5), 1, 5) : 4.3;
    this.rep = clamp(this.rep * 0.85 + rating * 0.15, 0, 5);
    this.money += total;
    this.earnedToday += total;
    this.mownToday++;
    st.doneToday = true;
    st.level = st.overgrown ? 1.25 : 0.08;
    this.week[`${this.weekday}:${lot.id}`] = 'done';
    if (++st.good >= 2 && st.strikes > 0) { st.strikes--; st.good = 0; }
    const firstTime = st.status === 'job';
    st.status = 'client';
    const extra = [tip ? `+$${tip} tip` : '', damage ? `−$${damage} damages` : ''].filter(Boolean).join(', ');
    if (byYou) {
      this.sfx.done();
      this.sfx.cash();
      this.cam.addTrauma(0.3);
      this.squash.jump(4);
      this.popups.spawn(`+$${total}`, this.mover.x, 2.2, this.mover.z, '#ffe066', 1.6, 1.6);
      for (let n = 0; n < 50; n++) {
        const c = lot.lawnCells[Math.floor(Math.random() * lot.lawnCells.length)];
        this.sparks.spawn(cellX(c), 0.2, cellZ(c), 0, 2 + Math.random() * 3, 0, 0.6, 1, 0.5, 0.25, 1 + Math.random(), -0.5);
      }
      this.hud.toast(`✨ #${lot.number} done! $${total}${extra ? ` (${extra})` : ''} · ${'★'.repeat(Math.round(rating))}`, 'big');
      if (firstTime) setTimeout(() => this.hud.toast(`📅 New regular! ${cap(lot.owner)}: every ${dayList(st.days)}`, 'good', 3600), 1600);
    } else {
      this.sfx.cash();
      this.hud.toast(`👷 ${this.crew[crew].name} finished #${lot.number}: +$${total}`, 'good');
    }
    this.notes.push(`✅ #${lot.number} ${cap(lot.owner)}${byYou ? '' : ` (by ${this.crew[crew].name})`}: $${total}${extra ? ` (${extra})` : ''}`);
    this.checkUnlocks();
  }

  // ---------------------------------------------------------------- bumps, gnomes
  private bump(impact: number, nx: number, nz: number) {
    this.bumpCd = 0.25;
    const k = Math.min(1, impact / 8);
    this.cam.addTrauma(0.1 + k * 0.3);
    this.sfx.bump(k);
    this.squash.squash(-(2 + k * 4));
    const l = Math.hypot(nx, nz) || 1;
    const cx = this.mover.x - (nx / l) * 0.8, cz = this.mover.z - (nz / l) * 0.8;
    for (let i = 0; i < 5 + k * 12; i++) {
      const a = Math.atan2(nz, nx) + (Math.random() - 0.5) * 2.2, s = 2 + Math.random() * 4 * k;
      this.sparks.spawn(cx, 0.4, cz, Math.cos(a) * s, 1 + Math.random() * 3, Math.sin(a) * s, 1, 0.85, 0.4, 0.12 + Math.random() * 0.08, 0.35, 10);
    }
    if (impact > 5.5 && Math.random() < 0.5) this.popups.spawn(['BONK!', 'CLUNK!', 'OOF!'][Math.floor(Math.random() * 3)], this.mover.x, 1.8, this.mover.z, '#ffe27a', 0.8, 0.9);
  }

  private buildGnomes() {
    const lam = (c: string) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.7, metalness: 0.02 });
    const ceramic = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.28, metalness: 0.05 });
    // One template gnome, batched into a few parts; every gnome in the world is an instance of it.
    const g = new THREE.Group();
    // body: blue tunic, boots, a white beard and a pointed red hat, on a little base
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.22, 0.06, 12), lam('#b9b2a4'));
    base.position.y = 0.03;
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.19, 0.36, 12), lam('#2f6fb5'));
    body.position.y = 0.24;
    for (const x of [-0.08, 0.08]) {
      const boot = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.08, 0.14), lam('#3b2b20'));
      boot.position.set(x, 0.09, 0.04);
      g.add(boot);
    }
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.12, 14, 10), lam('#f0c19a'));
    head.position.y = 0.5;
    const nose = new THREE.Mesh(new THREE.SphereGeometry(0.035, 8, 6), lam('#e8a882'));
    nose.position.set(0, 0.49, 0.115);
    const beard = new THREE.Mesh(new THREE.ConeGeometry(0.115, 0.26, 10), ceramic);
    beard.position.set(0, 0.4, 0.06);
    beard.rotation.x = Math.PI;
    const hat = new THREE.Mesh(new THREE.ConeGeometry(0.135, 0.38, 12), new THREE.MeshStandardMaterial({ color: '#d23a2c', roughness: 0.35, metalness: 0.05 }));
    hat.position.y = 0.76;
    hat.rotation.z = 0.08;
    const hatTip = new THREE.Mesh(new THREE.SphereGeometry(0.03, 6, 5), ceramic);
    hatTip.position.set(0.03, 0.95, 0);
    g.add(base, body, head, nose, beard, hat, hatTip);
    batchStatic(g);
    g.updateMatrixWorld(true);

    const spots = this.world.lots.flatMap((lot) => lot.gnomeSpots.map((s) => ({ lot, s })));
    for (const part of g.children as THREE.Mesh[]) {
      const mesh = new THREE.InstancedMesh(part.geometry, part.material, Math.max(1, spots.length));
      mesh.count = spots.length;
      mesh.castShadow = mesh.receiveShadow = true;
      this.world.scene.add(mesh);
      this.gnomeParts.push({ mesh, local: part.matrixWorld.clone() });
    }
    for (const { lot, s } of spots) {
      this.gnomes.push({ obj: new THREE.Object3D(), hx: s.x, hz: s.z, x: s.x, z: s.z, vx: 0, vz: 0, spin: 0, tip: 0, knocked: false, lot: lot.id });
    }
    this.resetGnomes();
  }

  private resetGnomes() {
    for (const g of this.gnomes) {
      Object.assign(g, { x: g.hx, z: g.hz, vx: 0, vz: 0, spin: 0, tip: 0, knocked: false });
      g.obj.position.set(g.x, 0, g.z);
      g.obj.rotation.set(0, Math.random() * 6, 0);
    }
    this.syncGnomes(this.gnomes.map((_, i) => i));
  }

  /** Copy the given gnomes' transforms into their instances. */
  private syncGnomes(which: number[]) {
    if (!which.length) return;
    const m = new THREE.Matrix4();
    for (const { mesh, local } of this.gnomeParts) {
      for (const i of which) {
        const o = this.gnomes[i].obj;
        o.updateMatrix();
        mesh.setMatrixAt(i, m.multiplyMatrices(o.matrix, local));
      }
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
    }
  }

  private updateGnomes(dt: number) {
    const m = this.active;
    const moved: number[] = [];
    this.gnomes.forEach((g, i) => {
      if (!g.knocked && this.phase === 'play' && Math.abs(g.x - m.x) < 2 && Math.abs(g.z - m.z) < 2) {
        const dx = g.x - m.x, dz = g.z - m.z, d = Math.hypot(dx, dz);
        if (d < m.o.radius + 0.25) {
          g.knocked = true;
          const sp = Math.max(3, m.speed * 1.4);
          g.vx = (dx / (d || 1)) * sp + m.vx * 0.5;
          g.vz = (dz / (d || 1)) * sp + m.vz * 0.5;
          g.spin = (Math.random() - 0.5) * 14;
          const st = this.lots[g.lot];
          st.gnome = true;
          st.grumpy = Math.min(1, st.grumpy + 0.15);
          this.sfx.gnome();
          this.cam.addTrauma(0.2);
          this.squash.squash(-3);
          this.popups.spawn(this.isActive(st) ? 'GNOME! −$10' : 'GNOME!', g.x, 1.4, g.z, '#ff8a7a', 1.1, 1);
        }
      }
      if (!g.knocked || (g.tip >= Math.PI / 2 && Math.abs(g.vx) + Math.abs(g.vz) + Math.abs(g.spin) < 0.01)) return;
      g.x += g.vx * dt; g.z += g.vz * dt;
      g.vx *= 1 - 2.5 * dt; g.vz *= 1 - 2.5 * dt; g.spin *= 1 - 2 * dt;
      g.tip = Math.min(Math.PI / 2, g.tip + dt * 7);
      g.obj.position.set(g.x, 0.12 * Math.sin(g.tip), g.z);
      g.obj.rotation.y += g.spin * dt;
      g.obj.rotation.x = g.tip;
      moved.push(i);
    });
    this.syncGnomes(moved);
  }

  // ---------------------------------------------------------------- visuals
  private updateWeather(dt: number, live: boolean) {
    const w = this.phase === 'title' ? 'sunny' : this.today;
    const k = Math.min(1, dt * 0.8);
    this.wx.rain += ((w === 'rain' ? 1 : 0) - this.wx.rain) * k;
    this.wx.cloud += ((w === 'rain' ? 1 : w === 'cloudy' ? 0.6 : w === 'windy' ? 0.3 : 0) - this.wx.cloud) * k;
    this.wx.wind += ((w === 'windy' ? 2.6 : w === 'rain' ? 1.5 : 1) - this.wx.wind) * k;
    this.grass.wind.value = this.wx.wind;
    const m = this.mover;
    this.rain.update(dt, m.x, m.z, this.wx.rain, (x, z) => this.sparks.spawn(x, 0.05, z, 0, 0.8, 0, 0.75, 0.85, 1, 0.08, 0.25, 6));
    this.sfx.rain(live ? this.wx.rain : 0);
    if (this.phase === 'play' && w === 'windy') {
      this.windT -= dt;
      if (this.windT <= 0) {
        this.windT = 0.35;
        const open = this.world.lots.filter((l) => this.open(l));
        const lot = open[Math.floor(Math.random() * open.length)];
        this.leaves.drop(lot);
        // now and then a whole drift lifts off and swirls
        if (Math.random() < 0.5) {
          const c = lot.pavedCells[Math.floor(Math.random() * lot.pavedCells.length)];
          this.leaves.gust(cellX(c), cellZ(c), 5.5, 6.5, 3.2, lot.id);
        }
      }
    }
  }

  /** Clouds crawl across the sky with the wind, and the dome stays centred on the camera. */
  private updateSky(dt: number) {
    const sky = this.world.sky;
    if (!sky) return;
    sky.position.set(this.engine.camera.position.x, 0, this.engine.camera.position.z);
    this.cloudT -= dt;
    if (this.cloudT > 0) return;
    this.cloudT = 0.05;
    for (const o of this.clouds) {
      o.position.x += dt * 0.05 * this.wx.wind * 40;
      const a = Math.atan2(o.position.z, o.position.x);
      const r = Math.hypot(o.position.x, o.position.z);
      if (r > 150) { o.position.x = Math.cos(a) * -140; o.position.z = Math.sin(a) * -140; }
    }
  }

  private buildMarkers() {
    const mk = (ch: string, bg: string, fg = '#fff', size = 72) => {
      const c = document.createElement('canvas');
      c.width = c.height = 128;
      const g = c.getContext('2d')!;
      g.fillStyle = 'rgba(0,0,0,0.25)';
      g.beginPath(); g.arc(64, 68, 54, 0, Math.PI * 2); g.fill();
      g.fillStyle = bg;
      g.beginPath(); g.arc(64, 62, 54, 0, Math.PI * 2); g.fill();
      g.lineWidth = 6; g.strokeStyle = '#fff'; g.stroke();
      g.fillStyle = fg;
      g.font = `900 ${size}px system-ui, sans-serif`;
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(ch, 64, 66);
      const t = new THREE.CanvasTexture(c);
      t.colorSpace = THREE.SRGBColorSpace;
      return t;
    };
    this.markerTex = {
      prospect: mk('!', '#f2a91e'), declined: mk('✕', '#8a8f98'), job: mk('$', '#24a35a'), due: mk('$', '#2b7de0'),
      done: mk('✓', '#24a35a'), booked: mk('📅', '#e8eef6', '#fff', 60), rival: mk('G', '#2b6fd6', '#9be15d'),
    };
    for (const lot of this.world.lots) {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.markerTex.prospect, depthTest: false, transparent: true }));
      s.position.set(lot.door.x, 4.6, lot.door.z);
      s.scale.set(1.5, 1.5, 1);
      s.renderOrder = 30;
      this.world.scene.add(s);
      this.markers.push(s);
    }
  }

  private markerKey(st: LotState) {
    if (st.status === 'client') return st.doneToday ? 'done' : st.days.includes(this.weekday) ? 'due' : 'booked';
    return st.status;
  }

  private updateMarkers(t: number) {
    this.world.lots.forEach((lot, i) => {
      const s = this.markers[i];
      s.visible = this.open(lot);
      if (!s.visible) return;
      const key = this.markerKey(this.lots[i]);
      const mat = s.material;
      if (mat.map !== this.markerTex[key]) { mat.map = this.markerTex[key]; mat.needsUpdate = true; }
      const urgent = key === 'job' || key === 'due';
      const pulse = urgent ? 1 + Math.sin(t * 5 + i) * 0.1 : 1;
      const small = key === 'declined' || key === 'done' || key === 'booked' || key === 'rival';
      const sc = (small ? 1.1 : 1.5) * pulse;
      s.scale.set(sc, sc, 1);
      mat.opacity = key === 'declined' || key === 'booked' ? 0.6 : 1;
      s.position.set(lot.door.x, 4.6 + Math.sin(t * 2.2 + i) * 0.18, lot.door.z);
      const near = Math.hypot(this.active.x - lot.door.x, this.active.z - lot.door.z);
      if (this.phase !== 'title') mat.opacity *= clamp((near - 2) / 4, 0.15, 1);
    });
    for (const s of this.world.streets) {
      const p = s.pump;
      const pulse = 0.5 + 0.5 * Math.sin(t * (this.refueling ? 9 : 2.5));
      p.ringMat.opacity = s.unlocked ? 0.35 + pulse * 0.4 + (this.fuel / this.fuelMax < 0.2 ? 0.25 : 0) : 0.1;
      const rs = 1 + pulse * 0.06;
      p.ring.scale.set(rs, rs, rs);
    }
  }

  /** Houses and tree crowns between the camera and the mower go see-through. */
  private updateFades(dt: number) {
    const m = this.active, k = Math.min(1, dt * 8);
    const playing = this.phase !== 'title';
    for (const lot of this.world.lots) {
      const b = lot.houseBox;
      const hide = playing && m.x > b.minX - 1.5 && m.x < b.maxX + 1.5 && b.maxZ > m.z - 0.5 && b.minZ < m.z + 7;
      const target = hide ? 0.14 : 1;
      if (Math.abs(lot.fade - target) < 0.002) continue;
      lot.fade += (target - lot.fade) * k;
      if (Math.abs(lot.fade - target) < 0.002) lot.fade = target;
      for (const mat of lot.houseMats) setFade(mat, lot.fade);
      if (lot.houseWire) setWire(lot.houseWire, (1 - lot.fade) * 0.95);
    }
    // Fade only trees that actually intersect the camera-to-player sightline. This avoids the old
    // proximity-only effect, which could make nearby trees disappear even when they were offscreen.
    const cam = this.engine.camera.position;
    const rayX = m.x - cam.x, rayZ = m.z - cam.z;
    const rayLen2 = rayX * rayX + rayZ * rayZ || 1;
    for (const tr of this.world.trees) {
      const along = ((tr.x - cam.x) * rayX + (tr.z - cam.z) * rayZ) / rayLen2;
      const cx = cam.x + rayX * along, cz = cam.z + rayZ * along;
      const lineY = cam.y + (1.05 - cam.y) * along;
      const intersects = along > 0.02 && along < 0.99 && Math.hypot(tr.x - cx, tr.z - cz) < 2.25 && lineY > 0.08 && lineY < tr.h + 3.2;
      const target = playing && intersects ? 0.14 : 1;
      if (Math.abs(tr.fade - target) < 0.002) continue;
      tr.fade += (target - tr.fade) * k;
      if (Math.abs(tr.fade - target) < 0.002) tr.fade = target;
      for (const mat of tr.mats) setFade(mat, tr.fade);
      setWire(tr.wire, (1 - tr.fade) * 0.95);
    }
  }

  /**
   * Redraw the sun's shadow map every other frame instead of every frame. Its view matrix is only
   * updated when it's redrawn, so static shadows stay exactly in place on the skipped frames; only
   * moving things (mowers, the crew, tumbling gnomes) see their shadow trail by a single frame.
   */
  private updateShadows() {
    const sm = this.engine.renderer.shadowMap;
    sm.autoUpdate = false;
    if (++this.shadowAge >= 2) { this.shadowAge = 0; sm.needsUpdate = true; }
  }

  private updateLighting() {
    const w = this.world, m = this.active;
    w.sun.position.set(m.x + 18, 32, m.z + 14);
    w.sun.target.position.set(m.x, 0, m.z);
    const h = this.phase === 'title' ? 10 : this.hour;
    const eve = clamp((h - 15) / 3, 0, 1), morn = clamp((10 - h) / 2, 0, 1);
    const cloud = this.wx.cloud;
    w.sun.color.setRGB(1, 0.96 - eve * 0.3 - morn * 0.06, 0.86 - eve * 0.5 - morn * 0.12);
    w.sun.intensity = (2.2 - eve * 0.7) * (1 - cloud * 0.6);
    w.hemi.intensity = (1.1 - eve * 0.35) * (1 - cloud * 0.15);
    const sky = this.tmp.set(0.62, 0.83, 0.94).lerp(new THREE.Vector3(0.95, 0.68, 0.5), eve * 0.75 * (1 - cloud * 0.6)).lerp(new THREE.Vector3(0.55, 0.6, 0.66), cloud * 0.8);
    // the panoramic sky dome sits under the scene background, and its tint follows the hour
    if (w.sky) (w.sky.material as THREE.MeshBasicMaterial).color.setRGB(0.55 + eve * 0.5 + cloud * 0.35, 0.55 + eve * 0.35 + cloud * 0.35, 0.58 + cloud * 0.35);
    (w.scene.fog as THREE.Fog).color.setRGB(sky.x, sky.y, sky.z, THREE.SRGBColorSpace);
  }

  // ---------------------------------------------------------------- HUD
  private pushHud() {
    const jobs: (JobLine & { d: number })[] = [];
    this.world.lots.forEach((lot, i) => {
      const st = this.lots[i];
      if (!this.isActive(st)) return;
      const r = this.remaining(lot);
      jobs.push({
        label: `#${lot.number} ${cap(lot.owner)}`,
        lawn: r.lawn, leaves: r.leaves, edge: r.edge, hedges: r.hedges, clippings: r.clippings,
        due: st.status === 'job' && this.difficulty === 'easy' ? 'no deadline' : fmtHour(st.deadline),
        here: this.curLot === i,
        trial: st.status === 'job',
        crew: st.crew >= 0 ? this.crew[st.crew]?.name ?? null : null,
        d: Math.hypot(lot.centre.x - this.active.x, lot.centre.z - this.active.z) + (st.crew >= 0 ? 1000 : 0) - (st.status === 'job' ? 500 : 0),
      });
    });
    jobs.sort((a, b) => a.d - b.d);
    this.hud.update({
      regulars: this.regulars, money: this.money, dayLabel: `${WEEKDAYS[this.weekday]} · Wk ${this.weekNo}`, hour: this.hour, rep: this.rep,
      weather: WEATHER[this.today].icon, fuel: this.fuel, fuelMax: this.fuelMax, refueling: this.refueling,
      can: this.canFuel, blades: this.blades, riding: this.riding, jobs,
      mounted: this.mounted, tool: this.tool ? toolDef(this.tool).icon + ' ' + toolDef(this.tool).name : null,
      toolFuel: this.tool === 'rake' ? -1 : this.toolFuel / this.toolFuelMax, loading: this.loading, mowerLoaded: this.mowerLoaded,
      stranded: this.fuel / Math.max(1, this.fuelMax) < 0.2 && this.canFuel <= 0.5 && !this.refueling && this.nearestPump().d >= PUMP_R + 1,
    });
  }

  private drawMinimap() {
    const cv = this.hud.minimap;
    const S = 1.2;
    const W = Math.round((MAX_X - MIN_X) * S), H = Math.round((MAX_Z - MIN_Z) * S);
    if (cv.width !== W) { cv.width = W; cv.height = H; }
    const g = cv.getContext('2d');
    if (!g) return;
    const X = (x: number) => (x - MIN_X) * S, Z = (z: number) => (z - MIN_Z) * S;
    g.fillStyle = '#4d7a35';
    g.fillRect(0, 0, W, H);
    g.fillStyle = '#3a3c41';
    for (let i = 0; i < STREETS.length; i++) g.fillRect(0, Z(streetZ(i) - 4), X(CROSS_MID + 4), 8 * S);
    g.fillRect(X(CROSS_MID - 4), Z(-4), 8 * S, Z(streetZ(STREETS.length - 1) + 4) - Z(-4));
    const colors: Record<string, string> = { prospect: '#f2a91e', declined: '#8a8f98', job: '#2ecc71', due: '#3b8eea', done: '#1d6b3c', booked: '#9fb8d6', rival: '#2b6fd6' };
    this.world.lots.forEach((lot, i) => {
      const a = lot.side > 0 ? { z0: lot.zc + 6 } : { z0: lot.zc - 30 };
      g.fillStyle = colors[this.markerKey(this.lots[i])];
      g.globalAlpha = this.open(lot) ? 0.6 : 0.15;
      g.fillRect(X(lot.x0) + 1, Z(a.z0), 22 * S - 2, 24 * S);
      g.globalAlpha = 1;
      const b = lot.houseBox;
      g.fillStyle = '#2b2b30';
      g.fillRect(X(b.minX), Z(b.minZ), (b.maxX - b.minX) * S, (b.maxZ - b.minZ) * S);
    });
    for (const s of this.world.streets) {
      if (!s.unlocked) { g.fillStyle = 'rgba(20,20,25,0.45)'; g.fillRect(0, Z(s.zc - 33), W, 66 * S); continue; }
      g.fillStyle = '#ffd23a';
      g.beginPath(); g.arc(X(s.pump.x), Z(s.pump.z), 2.5, 0, Math.PI * 2); g.fill();
    }
    // the rig and trailer, so you can always find where you left the truck
    g.fillStyle = '#c07ae0';
    g.fillRect(X(this.trailer.x) - 3, Z(this.trailer.z) - 2, 6, 4);
    g.fillRect(X(this.rigMover.x) - 3, Z(this.rigMover.z) - 2, 6, 4);
    const dot = (mv: Mover, color: string, r: number) => { g.fillStyle = color; g.beginPath(); g.arc(X(mv.x), Z(mv.z), r, 0, Math.PI * 2); g.fill(); };
    for (const c of this.crew) dot(c.npc.mover, '#5dff9a', 2.6);
    if (this.rival.active) dot(this.rival.npc.mover, '#5aa0ff', 2.6);
    const m = this.active;
    if (!this.riding) {
      g.fillStyle = '#ffd23a';
      g.beginPath(); g.arc(X(this.mowerPark.x), Z(this.mowerPark.z), 2.4, 0, Math.PI * 2); g.fill();
    }
    dot(m, '#fff', this.riding ? 3.2 : 2.6);
    g.strokeStyle = '#fff'; g.lineWidth = 1.5;
    g.beginPath(); g.moveTo(X(m.x), Z(m.z)); g.lineTo(X(m.x) + Math.sin(m.yaw) * 7, Z(m.z) + Math.cos(m.yaw) * 7); g.stroke();
  }
}

/** Push two overlapping movers apart and bounce their velocities; returns the closing speed. */
function separate(a: Mover, b: Mover) {
  const dx = b.x - a.x, dz = b.z - a.z, R = a.o.radius + b.o.radius;
  const d2 = dx * dx + dz * dz;
  if (d2 >= R * R || d2 < 1e-6) return 0;
  const d = Math.sqrt(d2), nx = dx / d, nz = dz / d, push = (R - d) / 2;
  a.x -= nx * push; a.z -= nz * push; b.x += nx * push; b.z += nz * push;
  const rv = (b.vx - a.vx) * nx + (b.vz - a.vz) * nz;
  if (rv >= 0) return 0;
  const j = -rv * 0.6;
  a.vx -= nx * j; a.vz -= nz * j; b.vx += nx * j; b.vz += nz * j;
  return -rv;
}

/**
 * Fade a house or tree material. Fully opaque, it renders in the opaque pass (front-to-back, with
 * early depth rejection); only while it's see-through does it switch to blended rendering.
 */
function setFade(mat: THREE.Material, fade: number) {
  mat.opacity = fade;
  mat.depthWrite = fade > 0.97;
  const transparent = fade < 1;
  if (mat.transparent !== transparent) { mat.transparent = transparent; mat.needsUpdate = true; }
}

/** Outline strength for a faded model; at zero the lines aren't drawn at all. */
function setWire(mat: THREE.LineBasicMaterial, opacity: number) {
  mat.opacity = opacity;
  mat.visible = opacity > 0.001;
}
