// The MRMS map. WebGL draws the map, two small canvases draw one gauge, and engine.wasm (C) works out every number:
// statistics and fill in worker.js; easing, picking, and labels here.
(() => {
  const root = document.querySelector(".mrms");
  const $ = (selector) => root.querySelector(selector);
  const $$ = (selector) => [...root.querySelectorAll(selector)];
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

  const HOURS = 50279; // from 2021-01-01 00:00 UTC
  const MONTHS = 69;
  const START = Date.UTC(2021, 0, 1);
  const MAP = { w: 4705.7, h: 2960.4 }; // km
  const GRID = { w: 241, h: 154 };
  const hourOf = (year, month) => (Date.UTC(year, month, 1) - START) / 36e5;
  const starts = Int32Array.from({ length: MONTHS + 1 }, (_, m) => Math.min(hourOf(2021, m), HOURS));
  const monthAt = (t) =>
    clamp(
      starts.findLastIndex((s) => s <= t),
      0,
      MONTHS - 1
    );

  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  const state = { metric: 0, time: [0, HOURS], season: null, dots: true, fill: true, some: true, gauge: -1 };
  const canvas = $(".mrms-canvas");
  let engine, worker, gl;

  // ---------------------------------------------------------------- colour

  // Values travel on a 0 to 1 scale that is even in ln MBR, atanh CC, and ln RMSE. `at` maps that to a place on the ramp.
  const asinh = Math.asinh(2.4);
  const metrics = [
    {
      at: (t) => 0.5 + (0.5 * Math.asinh(2.4 * (2 * t - 1))) / asinh,
      from: (v) => 0.5 + (0.5 * Math.log(v)) / Math.log(2.5),
      to: (t) => 2.5 ** (2 * t - 1),
      ticks: [0.4, 0.7, 1, 1.5, 2.5],
      digits: 1,
      beyond: [true, true],
      light: ["#053061", "#2166ac", "#4393c3", "#92c5de", "#d1e5f0", "#f7f7f7", "#fddbc7", "#f4a582", "#d6604d", "#b2182b", "#67001f"],
      dark: ["#b4d8ff", "#74b0ee", "#4685c4", "#305a86", "#26384c", "#29292b", "#4a2e2a", "#8a4033", "#cb5a42", "#f2886a", "#ffc4ad"],
    },
    {
      at: (t) => Math.tanh(t * Math.atanh(0.98)),
      from: (v) => Math.atanh(clamp(v, -0.9999, 0.9999)) / Math.atanh(0.98),
      to: (t) => Math.tanh(t * Math.atanh(0.98)),
      ticks: [0, 0.2, 0.4, 0.6, 0.8, 1],
      digits: 1,
      beyond: [true, false],
      light: ["#f7fbf8", "#e4f3e9", "#c6e6d1", "#97d0ad", "#57b083", "#1f8058", "#003f29"],
      dark: ["#252826", "#26322c", "#264636", "#276346", "#2f8a60", "#57ba87", "#c4f4d6"],
    },
    {
      at: (t) => t,
      from: (v) => Math.log10(v),
      to: (t) => 10 ** t,
      ticks: [1, 2, 5, 10],
      digits: 0,
      beyond: [true, true],
      unit: " mm",
      light: ["#fbf9fd", "#ebe4f5", "#d2c2e8", "#b096d6", "#8965bd", "#603697", "#320e5b"],
      dark: ["#28262c", "#3a3050", "#584083", "#7c5cb5", "#a384dc", "#c9b2f5", "#ece0ff"],
    },
  ];
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  function sample(stops, u) {
    const x = clamp(u, 0, 1) * (stops.length - 1);
    const i = Math.min(Math.floor(x), stops.length - 2);
    const [a, b] = [rgb(stops[i]), rgb(stops[i + 1])];
    return a.map((v, k) => v + (b[k] - v) * (x - i));
  }

  const brush = $(".mrms-bar").getContext("2d");
  const plain = (colour) => ((brush.fillStyle = colour), brush.fillStyle); // #rrggbb, however the stylesheet writes it
  let ink, paper, dark, accent, none;
  const ramp = { now: new Float32Array(1024), want: new Float32Array(1024), bytes: new Uint8Array(1024) };
  function colours() {
    const css = getComputedStyle(root);
    dark = document.documentElement.dataset.theme === "dark";
    [ink, paper, accent, none] = ["color", "--mrms-paper", "--mrms-radar", "--mrms-none"].map((k) => plain(css.getPropertyValue(k).trim()));
    const { at } = metrics[state.metric];
    const stops = metrics[state.metric][dark ? "dark" : "light"];
    for (let i = 0; i < 256; i++) ramp.want.set([...sample(stops, at(i / 255)), 255], 4 * i);
  }

  const text = (metric, t) => {
    const v = metrics[metric].to(t);
    return metric === 2 ? v.toFixed(1) : v.toFixed(2);
  };

  // The colour scale the way matplotlib draws one: black edge, pointed ends for values past it, ticks outside.
  const legend = { canvas: $(".mrms-bar"), w: 1, h: 1 };
  let marked = NaN; // place on the scale of the gauge under the pointer, or the open one
  function scale() {
    for (const b of $$("[data-metric]")) b.setAttribute("aria-checked", +b.dataset.metric === state.metric);
    const c = prepare(legend);
    const { ticks, digits, beyond, at, from, unit = "" } = metrics[state.metric];
    const stops = metrics[state.metric][dark ? "dark" : "light"];
    const [x0, x1, top, bottom] = [18.5, Math.round(legend.w - 16 - c.measureText(unit).width) + 0.5, 9.5, 21.5];
    const middle = (top + bottom) / 2;
    const X = (u) => x0 + u * (x1 - x0);
    const paint = c.createLinearGradient(x0, 0, x1, 0);
    stops.forEach((stop, i) => paint.addColorStop(i / (stops.length - 1), stop));
    c.lineJoin = "miter";
    c.fillStyle = paint;
    c.strokeStyle = ink;
    c.beginPath();
    c.moveTo(x0, top);
    c.lineTo(x1, top);
    if (beyond[1]) c.lineTo(x1 + 9, middle);
    c.lineTo(x1, bottom);
    c.lineTo(x0, bottom);
    if (beyond[0]) c.lineTo(x0 - 9, middle);
    c.closePath();
    c.fill();
    c.stroke();
    c.fillStyle = ink;
    c.beginPath();
    for (const v of ticks) {
      const [x, label] = [Math.round(X(at(from(v)))) + 0.5, v.toFixed(digits)];
      c.moveTo(x, bottom);
      c.lineTo(x, bottom + 4);
      c.textAlign = "center";
      c.fillText(label, x, bottom + 16);
      c.textAlign = "left";
      if (v === ticks.at(-1)) c.fillText(unit, x + c.measureText(label).width / 2, bottom + 16);
    }
    c.stroke();
    if (marked !== marked) return;
    c.beginPath();
    c.moveTo(X(marked), top - 1);
    c.lineTo(X(marked) - 5, top - 8);
    c.lineTo(X(marked) + 5, top - 8);
    c.fill();
  }

  // ---------------------------------------------------------------- drawing

  const camera = { x: MAP.w / 2, y: MAP.h / 2, s: 0 }; // centre in km, pixels per km
  const size = { w: 1, h: 1, dpr: 1, covered: 0 }; // `covered`: height the gauge panel hides
  let programs,
    buffers,
    textures,
    map,
    picked = -1;

  const HEAD = "#version 300 es\nprecision highp float;\n";
  const CAMERA = "uniform vec4 camera; uniform vec2 shift; vec4 place(vec2 km) { return vec4((km - camera.xy) * camera.zw + shift, 0, 1); }\n";
  const SHADERS = {
    land: [
      `${CAMERA}layout(location=0) in float corner; layout(location=1) in vec4 s;
      void main() { gl_Position = place(corner < .5 ? vec2(2350, 1480) : 4710. * (corner < 1.5 ? s.xy : s.zw)); }`,
      "out vec4 c; void main() { c = vec4(0); }",
    ],
    fill: [
      `${CAMERA}uniform vec2 extent; layout(location=0) in float corner; out vec2 p;
      void main() { p = extent * vec2(int(corner) & 1, int(corner) >> 1); gl_Position = place(p); }`,
      `uniform sampler2D field, terrain, ramp; uniform vec2 extent; uniform vec4 paper; uniform float relief, near; in vec2 p; out vec4 c;
      vec4 cubic(sampler2D s, vec2 g) { // B-spline from four bilinear reads
        vec2 n = vec2(textureSize(s, 0)), i = floor(g), f = g - i, h = 1. - f;
        vec2 w0 = h * h * h / 6., w3 = f * f * f / 6., w1 = (4. - 6. * f * f + 3. * f * f * f) / 6., w2 = 1. - w0 - w1 - w3;
        vec2 a = (i - .5 + w1 / (w0 + w1)) / n, b = (i + 1.5 + w3 / (w2 + w3)) / n, u = w2 + w3;
        return mix(mix(texture(s, a), texture(s, vec2(b.x, a.y)), u.x), mix(texture(s, vec2(a.x, b.y)), texture(s, b), u.x), u.y);
      }
      float height(vec2 q) {
        vec2 uv = vec2(q.x, extent.y - q.y) / extent;
        float v = texture(terrain, uv).r;
        if (near > 0.) v = mix(v, cubic(terrain, uv * vec2(textureSize(terrain, 0)) - .5).r, near);
        return 4.4 * v * v - .09;
      }
      void main() {
        vec4 m = cubic(field, p / 20. + 2.);
        float t = m.x + m.y * clamp(height(p) - m.z, -m.w, m.w);
        vec2 d = vec2(1.6, -1.6);
        float light = relief * tanh(7. * (height(p + d) - height(p - d)) / 4.5);
        c = vec4(mix(paper.rgb, texture(ramp, vec2(t * 255. / 256. + .5 / 256., .5)).rgb + light, paper.a), 1);
      }`,
    ],
    line: [
      `${CAMERA}uniform vec2 pixels; uniform float half_width; layout(location=0) in float corner; layout(location=1) in vec4 s; out float d;
      void main() {
        vec4 a = place(4710. * s.xy), b = place(4710. * s.zw);
        vec2 t = normalize((b.xy - a.xy) * pixels + vec2(1e-6, 0));
        d = (half_width + 1.) * float((int(corner) & 2) - 1);
        gl_Position = (int(corner) & 1) == 0 ? a : b;
        gl_Position.xy += 2. * d * vec2(-t.y, t.x) / pixels;
      }`,
      "uniform vec4 ink; uniform float half_width; in float d; out vec4 c; void main() { c = ink * clamp(half_width + .5 - abs(d), 0., 1.); }",
    ],
    dot: [
      `${CAMERA}uniform float radius, layer; layout(location=0) in float x; layout(location=1) in float y; layout(location=2) in vec2 v; layout(location=3) in float network;
      out float t; out float r; out float has; flat out float shape;
      void main() { // gauges without an estimate lie under the rest
        gl_Position = step(.5, v.y) == layer ? place(vec2(x, y)) : vec4(2, 2, 2, 1);
        t = v.x; has = v.y; r = radius * mix(.85, 1., v.y); shape = network; gl_PointSize = 2.6 * r + 2.;
      }`,
      `uniform sampler2D ramp; uniform vec4 ink; uniform float ring; uniform vec4 none; in float t; in float r; in float has; flat in float shape; out vec4 c;
      void main() { // circle, square, or diamond of equal area
        vec2 p = abs(gl_PointCoord - .5) * (2.6 * r + 2.);
        float d = shape < .5 ? length(p) : shape < 1.5 ? max(p.x, p.y) + .114 * r : (p.x + p.y) * .707 + .114 * r, a = clamp(r + .5 - d, 0., 1.);
        if (a <= 0.) discard;
        vec3 fill = mix(none.rgb, texture(ramp, vec2(t * 255. / 256. + .5 / 256., .5)).rgb, has);
        c = vec4(mix(fill, ink.rgb, ink.a * mix(.5, 1., has) * clamp(d - r + ring + .5, 0., 1.)), 1) * a;
      }`,
    ],
    ring: [
      `${CAMERA}uniform vec2 at; uniform float radius; layout(location=0) in float corner;
      void main() { gl_Position = place(at); gl_PointSize = 2. * radius + 6. + corner; }`,
      `uniform vec4 ink, paper; uniform float radius, ring; out vec4 c;
      void main() {
        float d = abs(length(gl_PointCoord - .5) * (2. * radius + 6.) - radius), a = clamp(ring + .5 - d, 0., 1.), b = clamp(ring + 2. - d, 0., 1.);
        c = mix(vec4(paper.rgb, 1), vec4(ink.rgb, 1), a) * max(a, b);
      }`,
    ],
    glyph: [
      `uniform vec2 pixels, box, shift; uniform float dpr; layout(location=0) in float corner; layout(location=1) in vec3 g; out vec2 uv;
      void main() {
        vec2 c = vec2(int(corner) & 1, int(corner) >> 1);
        uv = vec2((g.z + c.x) / 12., c.y);
        vec2 px = floor(g.xy * dpr + .5) + (c - .5) * box;
        gl_Position = vec4(px.x * 2. / pixels.x + shift.x, -px.y * 2. / pixels.y + shift.y, 0, 1);
      }`,
      `uniform sampler2D glyphs; uniform vec4 ink, paper; in vec2 uv; out vec4 c;
      void main() { vec2 a = texture(glyphs, uv).rg * ink.a; c = vec4(ink.rgb, 1) * a.r + vec4(paper.rgb, 1) * a.g * (1. - a.r); }`,
    ],
  };

  function program([vertex, fragment]) {
    const p = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, fragment],
    ]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, HEAD + source);
      gl.compileShader(s);
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    return p;
  }
  function uniforms(p) {
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      const logs = gl.getAttachedShaders(p).map((s) => gl.getShaderInfoLog(s));
      throw new Error([gl.getProgramInfoLog(p), ...logs].join("\n"));
    }
    const u = { p };
    for (let i = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i--; ) {
      const { name } = gl.getActiveUniform(p, i);
      u[name] = gl.getUniformLocation(p, name);
    }
    return u;
  }
  function texture(unit, filter = gl.LINEAR) {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t);
    for (const [k, v] of [
      [gl.TEXTURE_MIN_FILTER, filter],
      [gl.TEXTURE_MAG_FILTER, filter],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
    ])
      gl.texParameteri(gl.TEXTURE_2D, k, v);
    return t;
  }

  const FIELD = 0,
    TERRAIN = 1,
    RAMP = 2,
    GLYPHS = 3; // texture units
  const compile = () => Object.entries(SHADERS).map(([k, s]) => [k, program(s)]); // all at once, so the driver can work in parallel
  // Waits for the driver without holding up the page: asking for the result too early would.
  async function linked(compiled) {
    const parallel = gl.getExtension("KHR_parallel_shader_compile");
    while (parallel && compiled.some(([, p]) => !gl.getProgramParameter(p, parallel.COMPLETION_STATUS_KHR)))
      await new Promise((done) => setTimeout(done, 8));
    return compiled;
  }
  function setup(terrain, compiled) {
    programs = Object.fromEntries(compiled.map(([k, p]) => [k, uniforms(p)]));
    textures = [texture(FIELD), texture(TERRAIN), texture(RAMP), texture(GLYPHS, gl.NEAREST)];
    gl.activeTexture(gl.TEXTURE0 + FIELD);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, GRID.w, GRID.h);
    gl.activeTexture(gl.TEXTURE0 + TERRAIN);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, gl.RED, gl.UNSIGNED_BYTE, terrain);
    gl.activeTexture(gl.TEXTURE0 + RAMP);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 256, 1);

    const buffer = (data, usage = gl.STATIC_DRAW) => {
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, data, usage);
      return b;
    };
    const array = (...attributes) => {
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      attributes.forEach(([b, count, type, instanced], i) => {
        gl.bindBuffer(gl.ARRAY_BUFFER, b);
        gl.enableVertexAttribArray(i);
        gl.vertexAttribPointer(i, count, type, type === gl.UNSIGNED_SHORT, 0, 0);
        if (instanced) gl.vertexAttribDivisor(i, 1);
      });
      return vao;
    };
    // Attribute 0 is always the corner of the shape: Firefox is slow on a Mac when it is per instance or missing.
    const corner = [buffer(new Float32Array([0, 1, 2, 3])), 1, gl.FLOAT];
    buffers = { dots: buffer(16384 * 8, gl.DYNAMIC_DRAW), glyphs: buffer(4096 * 12, gl.DYNAMIC_DRAW), segments: buffer(map.segment) };
    buffers.quad = array(corner);
    buffers.segment = array(corner, [buffers.segments, 4, gl.UNSIGNED_SHORT, true]);
    buffers.glyph = array(corner, [buffers.glyphs, 3, gl.FLOAT, true]);
    buffers.dot = array(
      [buffer(map.x), 1, gl.FLOAT],
      [buffer(map.y), 1, gl.FLOAT],
      [buffers.dots, 2, gl.FLOAT],
      [buffer(map.network), 1, gl.UNSIGNED_BYTE]
    );
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    glyphs();
  }

  // Digits, stop, and minus with a halo: coverage in red, halo in green.
  const letter = { em: 11, w: 0, h: 0 };
  function glyphs() {
    const { dpr } = size;
    const w = (letter.w = Math.ceil(letter.em * 0.95 * dpr));
    const h = (letter.h = Math.ceil(letter.em * 1.6 * dpr));
    const c = new OffscreenCanvas(12 * w, h).getContext("2d", { willReadFrequently: true });
    const paint = (halo) => {
      c.clearRect(0, 0, 12 * w, h);
      c.font = `600 ${letter.em * dpr}px ${getComputedStyle(root).fontFamily}`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.lineJoin = "round";
      c.lineWidth = 2.6 * dpr;
      [..."0123456789.−"].forEach((s, i) => c[halo ? "strokeText" : "fillText"](s, (i + 0.5) * w, h / 2));
      return c.getImageData(0, 0, 12 * w, h).data;
    };
    const [a, b] = [paint(false), paint(true)];
    const data = new Uint8Array(24 * w * h);
    for (let i = 0; i < 12 * w * h; i++) data.set([a[4 * i + 3], b[4 * i + 3]], 2 * i);
    gl.activeTexture(gl.TEXTURE0 + GLYPHS);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, 12 * w, h, 0, gl.RG, gl.UNSIGNED_BYTE, data);
  }

  const heap = (Type, name, length) => new Type(engine.memory.buffer, engine[name].value, length);
  const channels = (colour, alpha = 1) => [...rgb(colour).map((v) => v / 255), alpha];
  const home = () => Math.min(size.w / MAP.w, size.h / MAP.h);

  let stale = true; // the values on the graphics card are behind those in the engine
  function draw() {
    const { w, h, dpr, covered } = size;
    const place = [camera.x, camera.y, (2 * camera.s) / w, (2 * camera.s) / h];
    const shift = [0, covered / h];
    const use = (name, values = {}) => {
      const u = programs[name];
      gl.useProgram(u.p);
      for (const [k, v] of Object.entries({ camera: place, shift, ...values }))
        if (u[k]) Array.isArray(v) ? gl[`uniform${v.length}fv`](u[k], v) : gl.uniform1f(u[k], v);
      for (const [k, unit] of [
        ["field", FIELD],
        ["terrain", TERRAIN],
        ["ramp", RAMP],
        ["glyphs", GLYPHS],
      ])
        if (u[k]) gl.uniform1i(u[k], unit);
    };
    const pixels = [w * dpr, h * dpr];

    if (stale) {
      gl.activeTexture(gl.TEXTURE0 + FIELD);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, GRID.w, GRID.h, gl.RGBA, gl.FLOAT, heap(Float32Array, "shown", GRID.w * GRID.h * 4));
      gl.activeTexture(gl.TEXTURE0 + RAMP);
      ramp.bytes.set(ramp.now);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, ramp.bytes);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffers.dots);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, heap(Float32Array, "dot", map.gauges * 2));
      stale = false;
    }

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(...channels(paper));
    gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);

    // Inside the coastline: every edge flips the stencil between itself and one fixed point.
    gl.bindVertexArray(buffers.segment);
    if (fade.fill > 0) {
      gl.disable(gl.BLEND);
      gl.enable(gl.STENCIL_TEST);
      gl.colorMask(false, false, false, false);
      gl.stencilFunc(gl.ALWAYS, 0, 1);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.INVERT);
      use("land");
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 3, map.coast);
      gl.colorMask(true, true, true, true);
      gl.stencilFunc(gl.EQUAL, 1, 1);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
      gl.bindVertexArray(buffers.quad);
      use("fill", {
        extent: [MAP.w, MAP.h],
        paper: channels(paper, fade.fill),
        relief: dark ? 0.07 : 0.09,
        near: clamp((camera.s * dpr * 3 - 1.5) / 2, 0, 1),
      });
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.disable(gl.STENCIL_TEST);
      gl.bindVertexArray(buffers.segment);
    }

    gl.enable(gl.BLEND);
    const line = (from, count, width) => {
      use("line", { pixels, half_width: (width * dpr) / 2, ink: channels(ink) });
      gl.vertexAttribPointer(1, 4, gl.UNSIGNED_SHORT, true, 0, from * 8);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    };
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.segments);
    line(map.coast, map.segments - map.coast, 0.5);
    line(0, map.coast, 1.1);
    gl.vertexAttribPointer(1, 4, gl.UNSIGNED_SHORT, true, 0, 0);

    const radius = clamp(1.15 * (camera.s / 0.19) ** 0.6, 0.6, 5.5) * dpr;
    if (fade.dots > 0) {
      gl.bindVertexArray(buffers.dot);
      const outline = channels(ink, clamp(camera.s - 0.05 * dpr, 0.35, 1)); // faint while the markers are tiny, so their colour shows
      for (const layer of [0, 1]) {
        use("dot", { layer, radius: radius * fade.dots, ring: Math.min(0.9 * dpr, radius * 0.4), ink: outline, none: channels(none) });
        gl.drawArrays(gl.POINTS, 0, map.gauges);
      }

      const clear = clamp((camera.s - 1.3) / 0.5, 0, 1) * fade.dots;
      if (clear > 0) {
        const n = engine.labels(state.metric, state.gauge, camera.x, camera.y, camera.s, w, h, letter.em);
        gl.bindVertexArray(buffers.glyph);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers.glyphs);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, heap(Float32Array, "glyph", n * 3));
        const lift = [0, shift[1] + (2 * (radius / dpr + letter.em * 0.75)) / h];
        use("glyph", { pixels, box: [letter.w, letter.h], dpr, shift: lift, ink: channels(ink, clear), paper: channels(paper) });
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
      }
    }
    gl.bindVertexArray(buffers.quad);
    for (const i of new Set([picked, state.gauge])) {
      if (i < 0) continue;
      use("ring", {
        at: [map.x[i], map.y[i]],
        radius: Math.max(radius + 1.5 * dpr, 5 * dpr),
        ring: 0.9 * dpr,
        ink: channels(ink),
        paper: channels(paper),
      });
      gl.drawArrays(gl.POINTS, 0, 1);
    }
  }

  // ---------------------------------------------------------------- frames: run only while something moves

  const fade = { dots: 1, fill: 1 };
  let frame = 0,
    last = 0,
    settling = true,
    flight = null,
    playing = 0;
  function wake() {
    if (!frame && map) frame = requestAnimationFrame(tick);
  }
  function tick(now) {
    const dt = last ? Math.min(now - last, 50) : 16; // last is 0 after a rest
    last = now;
    frame = 0;
    if (flight) {
      const k = clamp((now - flight.from) / flight.ms, 0, 1);
      flight.step(k < 0.5 ? 4 * k ** 3 : 1 - (2 - 2 * k) ** 3 / 2);
      if (k === 1) flight = null;
    }
    if (playing) play(now);
    if (settling) {
      const k = calm.matches ? 1 : 1 - Math.exp(-dt / (playing ? 160 : 80));
      let left = engine.ease(k);
      for (let i = 0; i < 1024; i++) {
        const d = ramp.want[i] - ramp.now[i];
        ramp.now[i] += d * k;
        left = Math.max(left, Math.abs(d) / 1024);
      }
      const want = { dots: +state.dots, fill: +(state.fill && state.some) };
      for (const layer of ["dots", "fill"]) {
        const d = want[layer] - fade[layer];
        fade[layer] += d * k;
        left = Math.max(left, Math.abs(d));
      }
      if (left < 0.002) {
        engine.ease(1);
        ramp.now.set(ramp.want);
        Object.assign(fade, want);
        settling = false;
      }
      stale = true;
    }
    draw();
    if (settling || flight || playing) wake();
    else last = 0;
  }
  function settle() {
    settling = true;
    wake();
  }

  // The path that keeps apparent speed constant while panning and zooming (van Wijk and Nuij, 2003).
  function fly(to, ms = 700) {
    near(to.s);
    const a = { ...camera, covered: size.covered };
    const [wa, wb] = [size.w / a.s, size.w / to.s];
    const [dx, dy] = [to.x - a.x, to.y - a.y];
    const d2 = dx * dx + dy * dy,
      d = Math.sqrt(d2),
      rho = 1.3;
    const log = (end) => {
      const b = (wb * wb - wa * wa + end * rho ** 4 * d2) / (2 * (end > 0 ? wa : wb) * rho * rho * d);
      return -Math.asinh(b);
    };
    const [r0, r1] = d > 1e-3 ? [log(1), log(-1)] : [0, Math.log(wb / wa)];
    const S = (r1 - r0) / rho;
    const step = (k) => {
      const r = r0 + k * (r1 - r0);
      const u = d > 1e-3 ? (wa * (Math.cosh(r0) * Math.tanh(r) - Math.sinh(r0))) / (rho * rho * d) : 0;
      const width = d > 1e-3 ? (wa * Math.cosh(r0)) / Math.cosh(r) : wa * (wb / wa) ** k;
      Object.assign(camera, k === 1 ? { x: to.x, y: to.y, s: to.s } : { x: a.x + u * dx, y: a.y + u * dy, s: size.w / width });
      size.covered = a.covered + k * ((to.covered ?? a.covered) - a.covered);
    };
    if (calm.matches) return (flight = null), step(1), wake();
    flight = { to, from: performance.now(), ms: clamp(ms * Math.abs(S) ** 0.5, 250, 1400), step };
    wake();
  }

  // ---------------------------------------------------------------- asking the worker: one question at a time, latest wins

  const queue = { select: { busy: false }, gauge: { busy: false } };
  function ask(type, message) {
    const q = queue[type];
    q.next = message;
    if (q.busy) return;
    q.busy = true;
    q.next = null;
    // One late answer dims what is out of date; a quick run of them never does.
    q.late = setTimeout(() => (type === "select" || !detail) && root.classList.add(`mrms-late-${type}`), 250);
    worker.postMessage({ type, ...message });
  }
  function answered(type, failed) {
    const q = queue[type];
    q.busy = false;
    if (!failed) {
      clearTimeout(q.late);
      root.classList.remove(`mrms-late-${type}`);
    }
    if (q.next) ask(type, q.next);
  }

  const seasons = { DJF: [11, 0, 1], MAM: [2, 3, 4], JJA: [5, 6, 7], SON: [8, 9, 10] };
  function months() {
    const words = [0, 0, 0];
    const [a, b] = [monthAt(state.time[0]), monthAt(state.time[1] - 1)];
    for (let m = a; m <= b; m++) if (!state.season || seasons[state.season].includes(m % 12)) words[m >> 5] |= 1 << (m & 31);
    return words;
  }
  let asked = "0,-1,-1,31"; // what the first paint shows
  function refresh() {
    if (!map) return;
    const { metric, season, gauge } = state;
    const [from, to] = state.time;
    const words = months();
    const key = [metric, words].join();
    if (key !== asked) ask("select", { metric, months: words, all: !season && from === 0 && to === HOURS });
    asked = key;
    if (gauge >= 0) {
      const wide = Math.max(chart.w - chart.left - chart.right, 100);
      const bar = [1, 2, 3, 6, 12, 24, 48, 120, 240, 720].find((b) => (wide * b) / (to - from) >= 3) ?? 720;
      const line = Math.max(1, Math.round((to - from) / wide / 2));
      ask("gauge", { index: gauge, from, to, bar, line, months: words, starts });
    }
  }

  // ---------------------------------------------------------------- time

  const NAMES = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
  function date(t) {
    const d = new Date(START + t * 36e5);
    return { year: d.getUTCFullYear(), month: NAMES[d.getUTCMonth()], day: d.getUTCDate(), hour: d.getUTCHours() };
  }
  const monthDay = (d) => `${d.month} ${d.day}`;
  // Jan 2021 – Sep 2026; May – Sep 2023; Jul 3 – 17, 2023
  function when([from, to]) {
    const whole = starts.includes(from) && starts.includes(to);
    const [a, b] = [date(from), date(to - 1)];
    const [first, last] = whole ? [a.month, b.month] : [monthDay(a), monthDay(b)];
    const comma = whole ? " " : ", ";
    const end = `${last}${comma}${b.year}`;
    if (a.year !== b.year) return `${first}${comma}${a.year} – ${end}`;
    if (first === last) return end;
    return a.month === b.month ? `${first} – ${b.day}, ${b.year}` : `${first} – ${end}`;
  }

  const track = $(".mrms-track");
  const [low, high] = $$(".mrms-handle");
  $$(".mrms-year").forEach((label, i) => {
    const [a, b] = [hourOf(2021 + i, 0), Math.min(hourOf(2022 + i, 0), HOURS)];
    Object.assign(label.style, { left: `${(100 * a) / HOURS}%`, width: `${(100 * (b - a)) / HOURS}%` });
  });
  function time(from, to) {
    state.time = [from, to];
    root.style.setProperty("--from", from / HOURS);
    root.style.setProperty("--to", to / HOURS);
    const label = $(".mrms-when");
    label.textContent = when(state.time);
    const [w, half] = [track.clientWidth, label.offsetWidth / 2];
    label.style.left = `${clamp((w * (from + to)) / 2 / HOURS, half, Math.max(half, w - half))}px`;
    low.setAttribute("aria-valuenow", monthAt(from));
    high.setAttribute("aria-valuenow", monthAt(to - 1));
    low.setAttribute("aria-valuetext", label.textContent);
    high.setAttribute("aria-valuetext", label.textContent);
    refresh();
  }
  const edge = (t) => starts.reduce((best, s, m) => (Math.abs(s - t) < Math.abs(starts[best] - t) ? m : best), 0);
  // Moves one end, or with both the window, to month edges.
  function slide(which, to, held) {
    let [a, b] = held;
    if (which === "low") a = clamp(to, 0, b - 1);
    else if (which === "high") b = clamp(to, a + 1, MONTHS);
    else [a, b] = [clamp(to, 0, MONTHS - (b - a)), clamp(to, 0, MONTHS - (b - a)) + b - a];
    if (starts[a] !== state.time[0] || starts[b] !== state.time[1]) time(starts[a], starts[b]);
  }
  const ends = () => [monthAt(state.time[0]), monthAt(state.time[1] - 1) + 1];

  let dragging = null;
  track.addEventListener("pointerdown", (e) => {
    const box = track.getBoundingClientRect();
    const t = ((e.clientX - box.left) / box.width) * HOURS;
    const reach = (14 / box.width) * HOURS;
    const [a, b] = state.time;
    const whole = a === 0 && b === HOURS;
    let which = whole || t < a || t > b ? "new" : "both";
    if (Math.abs(t - a) < reach && Math.abs(t - a) <= Math.abs(t - b)) which = "low";
    else if (Math.abs(t - b) < reach) which = "high";
    dragging = { which, t, whole, held: ends(), still: true };
    stop();
    track.setPointerCapture(e.pointerId);
    track.classList.add("mrms-dragging");
  });
  track.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const box = track.getBoundingClientRect();
    const t = ((e.clientX - box.left) / box.width) * HOURS;
    const { which, held } = dragging;
    if (dragging.still && Math.abs(t - dragging.t) / HOURS < 4 / box.width) return;
    dragging.still = false;
    if (which === "new") {
      const [a, b] = [Math.min(t, dragging.t), Math.max(t, dragging.t)].map(monthAt);
      time(starts[a], starts[b + 1]);
    } else slide(which, edge(which === "both" ? starts[held[0]] + t - dragging.t : t), held);
  });
  for (const type of ["pointerup", "pointercancel"])
    track.addEventListener(type, () => {
      // A press without a drag, off the window: bring the window here, or from the whole record take that year.
      if (type === "pointerup" && dragging?.still && dragging.which === "new") {
        const { t, whole, held } = dragging;
        const year = Math.floor(monthAt(t) / 12) * 12;
        if (whole) time(starts[year], starts[Math.min(year + 12, MONTHS)]);
        else slide("both", edge(t - (state.time[1] - state.time[0]) / 2), held);
      }
      dragging = null;
      track.classList.remove("mrms-dragging");
    });
  track.addEventListener("dblclick", () => time(0, HOURS));
  for (const [handle, which] of [
    [low, "low"],
    [high, "high"],
  ])
    handle.addEventListener("keydown", (e) => {
      const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -12, PageUp: 12, Home: -99, End: 99 }[e.key];
      if (!step) return;
      e.preventDefault();
      const held = ends();
      slide(which, held[which === "low" ? 0 : 1] + step, held);
    });

  // Steps the window along: by the month, or by the year when a season is chosen.
  let due = 0;
  function play(now) {
    if (now < due) return;
    const [a, b] = ends();
    const step = state.season ? 12 : 1;
    if (b + step > MONTHS) return stop();
    due = now + (state.season ? 1100 : 380);
    slide("both", a + step, [a, b]);
  }
  function stop() {
    playing = 0;
    $(".mrms-play").setAttribute("aria-pressed", "false");
  }
  $(".mrms-play").addEventListener("click", () => {
    if (playing) return stop();
    const [a, b] = ends();
    const span = b - a === MONTHS ? (state.season ? 12 : 3) : b - a;
    if (b - a === MONTHS || b + (state.season ? 12 : 1) > MONTHS) slide("both", 0, [0, span]);
    due = performance.now() + 900;
    playing = 1;
    $(".mrms-play").setAttribute("aria-pressed", "true");
    wake();
  });

  // ---------------------------------------------------------------- moving over the map

  const view = $(".mrms-view");
  const tip = $(".mrms-tip");
  const pointers = new Map();
  let engaged = false,
    moved = 0;
  const local = (e) => {
    const box = canvas.getBoundingClientRect();
    return [e.clientX - box.left, e.clientY - box.top];
  };
  const under = ([px, py]) => [camera.x + (px - size.w / 2) / camera.s, camera.y - (py - (size.h - size.covered) / 2) / camera.s];
  // The nearest view the camera may take. All the way out, the map sits still.
  function within(x, y, s) {
    const least = home();
    s = clamp(s, least, least * 64);
    const loose = clamp((s / least - 1) * 4, 0, 1);
    return { x: MAP.w / 2 + (clamp(x, 0, MAP.w) - MAP.w / 2) * loose, y: MAP.h / 2 + (clamp(y, 0, MAP.h) - MAP.h / 2) * loose, s };
  }
  function aim(x, y, s) {
    before = null; // moved by hand, so closing the gauge stays here
    Object.assign(camera, within(x, y, s));
    near(camera.s);
    wake();
  }
  const away = (s = camera.s) => s > home() * 1.01;
  function near(s) {
    canvas.style.touchAction = away(s) ? "none" : "pan-y"; // all the way out, a finger scrolls the page
    $("[data-zoom=out]").disabled = !away(s);
  }
  function zoomAt(at, factor) {
    flight = null;
    const { s } = within(0, 0, camera.s * factor);
    const [x, y] = under(at);
    const k = camera.s / s;
    aim(x + (camera.x - x) * k, y + (camera.y - y) * k, s);
  }

  let rest = 0;
  function hover(i, at) {
    if (i === picked && i < 0) return;
    if (i !== picked) {
      clearTimeout(rest); // fetch a gauge's hours once the pointer rests on it
      if (i >= 0) rest = setTimeout(() => worker.postMessage({ type: "prefetch", index: i }), 80);
    }
    picked = i;
    canvas.style.cursor = i >= 0 ? "pointer" : "";
    const t = i >= 0 ? heap(Float32Array, "value", 16384)[i] : NaN;
    tip.hidden = i < 0 || !at;
    if (!tip.hidden) {
      tip.textContent = t === t ? text(state.metric, t) + (metrics[state.metric].unit ?? "") : "No estimate";
      const x = (map.x[i] - camera.x) * camera.s + size.w / 2;
      const y = (camera.y - map.y[i]) * camera.s + (size.h - size.covered) / 2;
      tip.style.translate = `${x}px ${y}px`;
    }
    mark(i >= 0 ? t : held());
    wake();
  }
  const held = () => (detail ? metrics[state.metric].from(detail.summary[state.metric + 1]) : NaN); // the open gauge's value
  function mark(t) {
    marked = clamp(metrics[state.metric].at(t), 0, 1);
    scale();
  }

  canvas.addEventListener("pointerdown", (e) => {
    if (!map || e.button) return;
    engaged = true;
    flight = null;
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, local(e));
    if (pointers.size === 1) moved = 0;
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!map) return;
    const at = local(e);
    const was = pointers.get(e.pointerId);
    if (!was) {
      if (e.pointerType !== "touch") hover(engine.pick(...under(at), 14 / camera.s), at);
      return;
    }
    moved += Math.hypot(at[0] - was[0], at[1] - was[1]);
    if (moved > 4) {
      if (pointers.size === 1) {
        hover(-1);
        aim(camera.x - (at[0] - was[0]) / camera.s, camera.y + (at[1] - was[1]) / camera.s, camera.s);
      } else {
        const [, other] = [...pointers].find(([id]) => id !== e.pointerId);
        const gap = (p) => Math.hypot(p[0] - other[0], p[1] - other[1]);
        const middle = (p) => [(p[0] + other[0]) / 2, (p[1] + other[1]) / 2];
        const [m0, m1] = [middle(was), middle(at)];
        aim(camera.x - (m1[0] - m0[0]) / camera.s, camera.y + (m1[1] - m0[1]) / camera.s, camera.s);
        zoomAt(m1, gap(at) / Math.max(gap(was), 1));
      }
    }
    pointers.set(e.pointerId, at);
  });
  canvas.addEventListener("pointerup", (e) => {
    const single = pointers.size === 1;
    if (!pointers.delete(e.pointerId) || !single || moved > 4) return;
    const at = local(e);
    const i = engine.pick(...under(at), (e.pointerType === "touch" ? 26 : 18) / camera.s);
    if (i >= 0) show(i);
    else if (state.gauge >= 0) close();
  });
  canvas.addEventListener("pointercancel", (e) => pointers.delete(e.pointerId));
  view.addEventListener("pointerleave", () => {
    engaged = false;
    if (map) hover(-1);
  });
  canvas.addEventListener("pointerleave", () => map && !pointers.size && hover(-1));
  canvas.addEventListener(
    "wheel",
    (e) => {
      // The page keeps scrolling past the map until the map has been touched. A pinch always zooms.
      if (!map || !(engaged || e.ctrlKey)) return;
      if (e.deltaY > 0 && camera.s <= home() * 1.001) return;
      e.preventDefault();
      const lines = e.deltaMode ? 16 : 1;
      zoomAt(local(e), Math.exp(-clamp(e.deltaY * lines, -120, 120) * (e.ctrlKey ? 0.01 : 0.0025)));
      hover(-1);
    },
    { passive: false }
  );
  // Safari reports a trackpad pinch this way.
  let pinch = 1;
  for (const type of ["gesturestart", "gesturechange"])
    canvas.addEventListener(type, (e) => {
      e.preventDefault();
      if (map && !pointers.size && type === "gesturechange") zoomAt(local(e), e.scale / pinch);
      pinch = e.scale;
    });
  const nudge = (factor) => {
    const { x, y, s } = flight?.to ?? camera;
    before = null;
    fly(within(x, y, s * factor < home() * 1.1 ? 0 : s * factor), 420);
  };
  $("[data-zoom=in]").addEventListener("click", () => nudge(2.2));
  $("[data-zoom=out]").addEventListener("click", () => nudge(1 / 2.2));
  root.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!sources.hidden) tell(false);
      else if (state.gauge >= 0) close();
    }
    if (e.target !== canvas) return;
    const pan = away() && { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key];
    if (pan) aim(camera.x + (pan[0] * 80) / camera.s, camera.y + (pan[1] * 80) / camera.s, camera.s);
    else if (e.key === "+" || e.key === "=") nudge(2.2);
    else if (e.key === "-") nudge(1 / 2.2);
    else if (e.key === "Enter") {
      const i = engine.pick(camera.x, camera.y, 1e4);
      if (i >= 0) show(i);
    } else return;
    e.preventDefault();
  });

  // ---------------------------------------------------------------- one gauge

  const panel = $(".mrms-gauge");
  const chart = { canvas: $(".mrms-chart"), w: 1, h: 1, left: 58, right: 84 };
  const scatter = { canvas: $(".mrms-scatter"), w: 1, h: 1 };
  let detail = null,
    before = null,
    cursor = null;

  function show(index) {
    const first = state.gauge < 0;
    if (first) before = { x: camera.x, y: camera.y, s: camera.s };
    if (state.gauge !== index) detail = null;
    state.gauge = index;
    hover(-1);
    panel.hidden = false;
    root.classList.add("mrms-open");
    measure();
    const covered = getComputedStyle(panel).position === "absolute" ? panel.offsetHeight : 0;
    fly({ x: map.x[index], y: map.y[index], s: Math.max(camera.s, size.w / (first ? 420 : 1e4)), covered });
    refresh();
  }
  function close() {
    state.gauge = -1;
    detail = null;
    panel.hidden = true;
    root.classList.remove("mrms-open");
    for (const b of $$("[data-metric]")) b.lastElementChild.textContent = "";
    mark(NaN);
    const { x, y, s } = before ?? camera;
    fly({ ...within(x, y, s), covered: 0 });
  }
  $(".mrms-close").addEventListener("click", close);

  function prepare(target) {
    const { dpr } = size;
    const c = target.canvas.getContext("2d");
    const [w, h] = [Math.round(target.w * dpr), Math.round(target.h * dpr)];
    if (target.canvas.width !== w || target.canvas.height !== h) Object.assign(target.canvas, { width: w, height: h });
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, target.w, target.h);
    c.font = `12px ${getComputedStyle(root).fontFamily}`;
    c.lineJoin = "round";
    return c;
  }
  const faint = (alpha) => `rgba(${rgb(ink)}, ${alpha})`;
  // A round number at or above v, and how many steps to cut it into.
  function nice(v) {
    const p = 10 ** Math.floor(Math.log10(Math.max(v, 1e-9)));
    const [k, cuts] = [
      [1, 5],
      [2, 4],
      [3, 3],
      [4, 4],
      [6, 3],
      [8, 4],
      [10, 5],
    ].find(([k]) => k * p >= v * 0.999);
    return [k * p, cuts];
  }
  // A black frame with ticks outside; each tick is [place, label, length].
  function axes(c, { x0, x1, top, bottom }, xs, ys) {
    c.strokeStyle = c.fillStyle = ink;
    c.lineWidth = 1;
    c.beginPath();
    c.rect(x0, top, x1 - x0, bottom - top);
    c.textAlign = "center";
    c.textBaseline = "alphabetic";
    for (const [x, label = "", length = 4] of xs) {
      c.moveTo(x, bottom);
      c.lineTo(x, bottom + length);
      c.fillText(label, x, bottom + 16);
    }
    c.textAlign = "right";
    c.textBaseline = "middle";
    for (const [y, label = "", length = 4] of ys) {
      c.moveTo(x0, y);
      c.lineTo(x0 - length, y);
      c.fillText(label, x0 - 7, y);
    }
    c.stroke();
  }
  const per = (n, unit) => `mm / ${n > 1 ? `${n} ${unit}s` : unit}`;
  function sideways(c, label, x, y) {
    c.save();
    c.translate(x, y);
    c.rotate(-Math.PI / 2);
    c.textAlign = "center";
    c.fillText(label, 0, 0);
    c.restore();
  }

  // Tick marks for hours from..to, about `gap` pixels apart or more.
  function clock(from, to, pixels, gap = 58) {
    const per = pixels / (to - from);
    const hours = [1, 3, 6, 12, 24, 48, 120, 240].find((h) => h * per >= gap);
    const out = [];
    if (hours) {
      for (let t = Math.ceil(from / hours) * hours; t < to; t += hours) {
        const d = date(t);
        if (hours > 24 && d.day > 28) continue;
        out.push([t, d.hour ? `${d.hour}:00` : monthDay(d)]);
      }
      return out;
    }
    const step = [1, 3, 6, 12].find((m) => m * 730 * per >= gap) ?? 12;
    for (let m = 0; m <= MONTHS; m += step) {
      const t = hourOf(2021, m);
      if (t >= from && t < to) out.push([t, m % 12 ? NAMES[m % 12] : `${2021 + m / 12}`]);
    }
    return out;
  }

  function drawChart() {
    const c = prepare(chart);
    const { from, to, first, bar, line, bars, lines, gaps } = detail;
    const { w, h, left, right } = chart;
    const [x0, x1] = [left + 0.5, Math.round(w - right) + 0.5];
    const X = (t) => x0 + ((t - from) / (to - from)) * (x1 - x0);
    const upper = { x0, x1, top: 8.5, bottom: Math.round(h * 0.55) + 0.5 };
    const lower = { x0, x1, top: upper.bottom + 16, bottom: Math.round(h) - 21.5 };

    // Running totals above, sums per bar below: the gauge rises, the radar hangs.
    const n = lines.length / 2;
    const total = new Float64Array(2 * (n + 1));
    for (let i = 0; i < n; i++) for (const k of [0, 1]) total[2 * (i + 1) + k] = total[2 * i + k] + lines[2 * i + k];
    const [top, cuts] = nice(Math.max(total[2 * n], total[2 * n + 1], 1));
    const Y = (v) => upper.bottom - (v / top) * (upper.bottom - upper.top);
    const [peak] = nice(bars.reduce((a, b) => Math.max(a, b), 1));
    const middle = Math.round((lower.top + lower.bottom) / 2) + 0.5;
    const reach = lower.bottom - middle;

    c.fillStyle = faint(0.1);
    const shade = (a, b) => {
      for (const p of [upper, lower]) c.fillRect(X(a), p.top, Math.max(X(b) - X(a), 0.5), p.bottom - p.top);
    };
    for (let i = 0; i < gaps.length; i += 2) shade(gaps[i], gaps[i + 1]);
    if (state.season)
      for (let m = monthAt(from); m <= monthAt(to - 1); m++)
        if (!seasons[state.season].includes(m % 12)) shade(Math.max(starts[m], from), Math.min(starts[m + 1], to));

    const width = Math.max(((x1 - x0) * bar) / (to - from) - 1, 1);
    for (const k of [0, 1]) {
      c.fillStyle = k ? accent : ink;
      for (let i = k; i < bars.length; i += 2) {
        if (!bars[i]) continue;
        const [x, tall] = [X(first + ((i - k) / 2) * bar), Math.max((bars[i] / peak) * reach, 0.75)];
        const [a, b] = [Math.max(x, x0), Math.min(x + width, x1)];
        if (b > a) c.fillRect(a, k ? middle : middle - tall, b - a, tall);
      }
    }
    for (const k of [1, 0]) {
      c.strokeStyle = k ? accent : ink;
      c.lineWidth = 1.75;
      c.beginPath();
      for (let i = 0; i <= n; i++) c.lineTo(X(Math.min(from + i * line, to)), Y(total[2 * i + k]));
      c.stroke();
    }

    // Under the cursor: the place on the lines, and the bar it falls in.
    const at = cursor === null ? -1 : clamp(Math.round(((cursor - x0) / (x1 - x0)) * ((to - from) / line)), 0, n);
    const b = clamp(Math.floor((from + at * line - first) / bar), 0, bars.length / 2 - 1);
    const start = first + b * bar;
    const d = date(start);
    const stamp = { text: bar < 24 ? `${monthDay(d)}, ${d.year} ${d.hour}:00` : when([start, Math.min(start + bar, to)]) };
    stamp.half = c.measureText(stamp.text).width / 2;
    stamp.x = clamp(X(from + at * line), x0 + stamp.half, x1 - stamp.half);

    const xs = clock(from, to, x1 - x0).map(([t, label]) => {
      const x = Math.round(X(t)) + 0.5;
      return [x, at < 0 || Math.abs(x - stamp.x) > stamp.half + 6 + c.measureText(label).width / 2 ? label : ""];
    });
    const ys = Array.from({ length: cuts + 1 }, (_, i) => (i * top) / cuts).map((v) => [Math.round(Y(v)) + 0.5, v.toLocaleString("en-US")]);
    axes(
      c,
      upper,
      xs.map(([x]) => [x]),
      ys
    );
    axes(c, lower, xs, [
      [lower.top, peak],
      [middle, 0],
      [lower.bottom, peak],
    ]);
    c.beginPath();
    c.moveTo(x0, middle);
    c.lineTo(x1, middle);
    c.stroke();
    sideways(c, "mm", 7, (upper.top + upper.bottom) / 2);
    sideways(c, bar < 24 ? per(bar, "hour") : per(bar / 24, "day"), 7, middle);

    const end = at < 0 ? n : at;
    const values = [total[2 * end], total[2 * end + 1]];
    const y = values.map(Y);
    if (at >= 0) {
      const x = X(Math.min(from + at * line, to));
      c.beginPath();
      for (const p of [upper, lower]) {
        c.moveTo(x, p.top);
        c.lineTo(x, p.bottom);
      }
      c.stroke();
      for (const k of [0, 1]) {
        c.fillStyle = k ? accent : ink;
        c.beginPath();
        c.arc(x, y[k], 3, 0, 7);
        c.fill();
      }
      c.fillStyle = ink;
      c.textAlign = "center";
      c.textBaseline = "alphabetic";
      c.fillText(stamp.text, stamp.x, lower.bottom + 16);
      c.textBaseline = "middle";
      const side = x > (x0 + x1) / 2 ? -1 : 1;
      c.textAlign = side < 0 ? "right" : "left";
      for (const k of [0, 1]) {
        const label = bars[2 * b + k].toFixed(1);
        const [lx, ly] = [x + side * 6, k ? lower.bottom - 9 : lower.top + 10];
        const wide = c.measureText(label).width;
        c.fillStyle = paper;
        c.fillRect(side < 0 ? lx - wide - 2 : lx - 2, ly - 8, wide + 4, 15);
        c.fillStyle = ink;
        c.fillText(label, lx, ly);
      }
    }

    // Names and amounts at the line ends, kept apart.
    const above = y[1] <= y[0] ? 1 : 0;
    const apart = Math.max(15, (y[1 - above] - y[above]) / 2);
    const between = clamp((y[0] + y[1]) / 2, upper.top + 8 + apart, Math.max(upper.bottom - 6 - apart, upper.top + 8 + apart));
    [y[above], y[1 - above]] = [between - apart, between + apart];
    c.textAlign = "left";
    c.textBaseline = "middle";
    for (const k of [0, 1]) {
      c.fillStyle = k ? accent : ink;
      c.fillRect(x1 + 8, y[k] - 10, 10, 3);
      c.fillStyle = ink;
      c.fillText(k ? "MRMS" : "Gauge", x1 + 22, y[k] - 8);
      c.fillText(`${Math.round(values[k]).toLocaleString("en-US")} mm`, x1 + 22, y[k] + 6);
    }
  }

  function drawScatter() {
    const c = prepare(scatter);
    const { pairs } = detail; // tenths of a millimetre
    const most = pairs.reduce((a, b) => Math.max(a, b), 100);
    const decades = Math.max(1, Math.ceil(Math.log10(most / 10) - 0.05));
    const side = Math.floor(Math.min(scatter.w - 64, scatter.h - 46));
    const box = { x0: 48.5, x1: 48.5 + side, top: 8.5, bottom: 8.5 + side };
    const P = (v) => clamp(Math.log10(v / 10) / decades, 0, 1) * side;
    c.strokeStyle = c.fillStyle = ink;
    c.beginPath();
    c.moveTo(box.x0, box.bottom);
    c.lineTo(box.x1, box.top);
    c.stroke();
    c.globalAlpha = clamp(18 / Math.sqrt(pairs.length + 1), 0.25, 0.8);
    for (let i = 0; i < pairs.length; i += 2) c.fillRect(box.x0 + P(pairs[i]) - 1, box.bottom - P(pairs[i + 1]) - 1, 2, 2);
    c.globalAlpha = 1;
    const ticks = [];
    for (let k = 0; k <= decades; k++)
      for (let m = 1; m < 10 && (k < decades || m === 1); m++) ticks.push([Math.round(P(10 * m * 10 ** k)), m === 1 ? 10 ** k : "", m === 1 ? 4 : 2]);
    axes(
      c,
      box,
      ticks.map(([p, ...rest]) => [box.x0 + p, ...rest]),
      ticks.map(([p, ...rest]) => [box.bottom - p, ...rest])
    );
    c.textAlign = "center";
    c.textBaseline = "alphabetic";
    c.fillText(`Gauge (${per(1, "hour")})`, (box.x0 + box.x1) / 2, box.bottom + 32);
    c.textBaseline = "middle";
    sideways(c, `MRMS (${per(1, "hour")})`, 8, (box.top + box.bottom) / 2);
  }

  function detailed(message) {
    if (message.index !== state.gauge) return;
    detail = message;
    const { id, net, elevation, summary } = message;
    $(".mrms-id").textContent = id.replace("@coop", "");
    $(".mrms-net").textContent = id.endsWith("@coop") ? "COOP" : ["GHCNh", "ASOS", "HADS"][net];
    $(".mrms-elevation").textContent = `${elevation.toLocaleString("en-US")} m`;
    $(".mrms-elevation").parentElement.hidden = elevation === -32768; // unknown
    $$("[data-metric]").forEach((b, k) => {
      const v = summary[k + 1];
      b.lastElementChild.textContent = v === v ? v.toFixed(k === 2 ? 1 : 2) + (metrics[k].unit ?? "") : "–";
    });
    mark(held()); // NaN hides it
    drawChart();
    drawScatter();
  }

  // The chart zooms like the map, and takes the slider and the map's months with it.
  function span(from, to) {
    const least = 24;
    const wide = clamp(to - from, least, HOURS);
    const a = clamp(Math.round(from), 0, HOURS - Math.round(wide));
    time(a, a + Math.round(wide));
  }
  const over = (e) => clamp((e.clientX - chart.canvas.getBoundingClientRect().left - chart.left) / (chart.w - chart.left - chart.right), 0, 1);
  chart.canvas.addEventListener(
    "wheel",
    (e) => {
      const [a, b] = state.time;
      if (!(engaged || e.ctrlKey) || (e.deltaY > 0 && b - a === HOURS)) return;
      e.preventDefault();
      stop();
      const unit = e.deltaMode ? 16 : 1;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const d = ((e.deltaX * unit) / (chart.w - chart.left - chart.right)) * (b - a);
        return span(a + d, b + d);
      }
      const k = Math.exp(clamp(e.deltaY * unit, -120, 120) * (e.ctrlKey ? 0.012 : 0.003));
      const t = a + over(e) * (b - a);
      span(t - (t - a) * k, t + (b - t) * k);
    },
    { passive: false }
  );
  const fingers = new Map();
  chart.canvas.addEventListener("pointerdown", (e) => {
    engaged = true;
    chart.canvas.setPointerCapture(e.pointerId);
    fingers.set(e.pointerId, over(e));
    stop();
  });
  chart.canvas.addEventListener("pointermove", (e) => {
    const box = chart.canvas.getBoundingClientRect();
    const was = fingers.get(e.pointerId);
    const [a, b] = state.time;
    cursor = clamp(e.clientX - box.left, chart.left, chart.w - chart.right);
    if (was !== undefined && (fingers.size > 1 || b - a < HOURS)) {
      const now = over(e);
      if (fingers.size === 1) span(a - (now - was) * (b - a), b - (now - was) * (b - a));
      else {
        const [, other] = [...fingers].find(([id]) => id !== e.pointerId);
        const k = Math.abs(was - other) / Math.max(Math.abs(now - other), 0.02);
        const t = a + other * (b - a);
        span(t - (t - a) * k, t + (b - t) * k);
      }
      fingers.set(e.pointerId, now);
      cursor = null;
    }
    if (detail) drawChart();
  });
  chart.canvas.addEventListener("pointerup", (e) => {
    fingers.delete(e.pointerId);
    cursor = clamp(e.clientX - chart.canvas.getBoundingClientRect().left, chart.left, chart.w - chart.right);
    if (detail) drawChart();
  });
  chart.canvas.addEventListener("pointercancel", (e) => fingers.delete(e.pointerId));
  chart.canvas.addEventListener("pointerleave", (e) => {
    if (e.pointerType === "touch") return; // a tap leaves the reading up
    cursor = null;
    if (detail) drawChart();
  });

  for (const c of [canvas, chart.canvas]) c.addEventListener("touchstart", (e) => e.touches.length > 1 && e.preventDefault(), { passive: false });

  // ---------------------------------------------------------------- controls, size, start

  root.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.metric) {
      state.metric = +b.dataset.metric;
      colours();
      mark(held());
      settle();
      refresh();
    } else if (b.dataset.season) {
      state.season = state.season === b.dataset.season ? null : b.dataset.season;
      for (const s of $$("[data-season]")) s.setAttribute("aria-pressed", s.dataset.season === state.season);
      const part = (m) => `currentColor ${(100 * starts[m]) / HOURS}% ${(100 * starts[m + 1]) / HOURS}%`;
      const rest = (m) => part(m).replace("currentColor", "transparent");
      const stripes = [...starts.keys()].slice(0, MONTHS).map((m) => (seasons[state.season]?.includes(m % 12) ? part(m) : rest(m)));
      $(".mrms-window").style.background = state.season ? `linear-gradient(90deg, ${stripes})` : "";
      refresh();
    } else if (b.dataset.layer) {
      state[b.dataset.layer] = !state[b.dataset.layer];
      b.setAttribute("aria-pressed", state[b.dataset.layer]);
      $(".mrms-key").hidden = !state.dots;
      settle();
    }
  });

  const about = $(".mrms-about");
  const sources = $(".mrms-sources");
  function tell(open) {
    sources.hidden = !open;
    about.setAttribute("aria-expanded", open);
  }
  about.addEventListener("click", () => tell(sources.hidden));
  document.addEventListener("pointerdown", (e) => {
    if (!sources.hidden && !sources.contains(e.target) && !about.contains(e.target)) tell(false);
  });

  function measure() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const [w, h] = [canvas.clientWidth, canvas.clientHeight];
    if (!w || !h) return; // hidden
    const same = size.dpr === dpr;
    const resting = camera.s <= home() * 1.001;
    Object.assign(size, { w, h, dpr });
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      Object.assign(canvas, { width: Math.round(w * dpr), height: Math.round(h * dpr) });
      Object.assign(camera, within(camera.x, camera.y, resting ? 0 : camera.s));
      near(camera.s);
    }
    for (const c of [chart, scatter, legend]) Object.assign(c, { w: c.canvas.clientWidth, h: c.canvas.clientHeight });
    scale();
    if (gl && programs && !same) glyphs();
  }
  function resized() {
    measure();
    if (!map) return;
    if (state.gauge >= 0) {
      size.covered = getComputedStyle(panel).position === "absolute" ? panel.offsetHeight : 0;
      refresh();
    }
    time(...state.time);
    draw();
  }

  function repaint() {
    colours();
    scale();
    settle();
    if (detail) {
      drawChart();
      drawScatter();
    }
  }

  async function start() {
    gl = canvas.getContext("webgl2", { alpha: false, antialias: false, stencil: true, powerPreference: "high-performance" });
    if (!gl) throw new Error("no WebGL2");
    const shaders = linked(compile()); // while the data are on their way
    const { base, engine: code, terrain, worker: script, first, second, series } = root.dataset;
    const get = (url) => fetch(url).then((r) => (r.ok ? r : Promise.reject(new Error(`${r.status} ${url}`))));
    const picture = get(terrain)
      .then((r) => r.blob())
      .then((b) => createImageBitmap(b, { colorSpaceConversion: "none", premultiplyAlpha: "none" }));
    const module = get(code)
      .then((r) => r.arrayBuffer())
      .then((b) => WebAssembly.compile(b));
    const data = get(base).then((r) => r.arrayBuffer());

    worker = new Worker(script);
    const arrived = new Promise((resolve, reject) => {
      worker.onerror = reject;
      worker.onmessage = ({ data: m }) => {
        if (m.type === "map") return resolve(m);
        if (m.type === "error") {
          console.error("mrms:", m.during, m.message);
          if (m.during === "start") reject(new Error(m.message));
          if (m.during === "select") asked = ""; // so the next change asks again
          if (queue[m.during]) answered(m.during, true);
          return;
        }
        if (m.type === "select" && m.metric === state.metric) {
          heap(Float32Array, "value", 16384).set(m.value);
          heap(Float32Array, "field", m.field.length).set(m.field);
          state.some = m.count >= 10; // the engine fills from ten gauges up
          settle();
        }
        if (m.type === "loaded") return (asked = ""), refresh(); // the first paint rounds the full record
        if (m.type === "gauge") detailed(m);
        answered(m.type);
      };
    });
    const [compiled, bytes] = await Promise.all([module, data]);
    const version = new URL(base, location).search;
    const absolute = (u) => new URL(u, location).href;
    worker.postMessage(
      { type: "start", module: compiled, base: bytes, first: absolute(first), second: absolute(second), series: absolute(series), version },
      [bytes]
    );
    engine = (await WebAssembly.instantiate(compiled, {})).exports;
    const [m, image, compiledShaders] = await Promise.all([arrived, picture, shaders]);
    map = m;
    for (const [name, a] of [
      ["gx", m.x],
      ["gy", m.y],
      ["value", m.value],
      ["field", m.field],
    ])
      heap(Float32Array, name, a.length).set(a);
    engine.adopt(m.gauges);
    engine.ease(1);
    measure();
    colours();
    ramp.now.set(ramp.want);
    setup(image, compiledShaders);
    canvas.addEventListener("webglcontextlost", (e) => e.preventDefault());
    canvas.addEventListener("webglcontextrestored", () => {
      setup(image, compile());
      stale = true;
      wake();
    });
    settling = false;
    draw();
    root.classList.add("mrms-ready");
    new ResizeObserver(resized).observe(view);
    new MutationObserver(repaint).observe(document.documentElement, { attributeFilter: ["data-theme"] });
  }

  colours();
  measure();
  time(0, HOURS);
  const watch = new IntersectionObserver(
    (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      watch.disconnect();
      start().catch((error) => {
        console.error("mrms:", error);
        worker?.terminate();
        root.classList.add("mrms-failed");
        root.replaceChildren(Object.assign(new Image(), { src: root.dataset.still, alt: "Map" })); // a picture instead
      });
    },
    { rootMargin: "1200px" }
  );
  watch.observe(root);
})();
