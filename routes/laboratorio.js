// ══════════════════════════════════════════════════════════════
// LABORATORIO — órdenes, catálogo, plantillas, resultados, adjuntos, PDF
// No calcula diagnósticos ni trae rangos universales: los intervalos los define cada clínica.
// ══════════════════════════════════════════════════════════════
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const { pdfLab, sha256 } = require('./pdf');

module.exports = function ({ app, pool, verificarToken, requireRoles, audit, notificar, ah }) {
  const TZ_H = Math.trunc(Number(process.env.CLINIC_TZ_OFFSET_HOURS ?? 5)) || 0;
  const AHORA = `DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${TZ_H} HOUR)`;
  const MAX_MB = Number(process.env.LAB_MAX_MB || 10);
  const ESTADOS_PARAM = ['no_realizado', 'no_disponible', 'muestra_insuficiente'];
  const TIPOS = ['numerico', 'cualitativo', 'texto'];
  const todos = requireRoles('propietario', 'veterinario', 'recepcion');
  const clinico = requireRoles('propietario', 'veterinario');
  const admin = requireRoles('propietario');

  const txt = (v, n) => String(v ?? '').trim().slice(0, n);
  const num = (v) => { const n = parseFloat(String(v ?? '').replace(',', '.')); return isNaN(n) ? null : n; };
  const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const esClin = (req) => ['propietario', 'veterinario'].includes(req.user.rol);

  // Veterinario/propietario siempre; recepción solo si el propietario le dio permiso de laboratorio
  async function esLab(req) {
    if (esClin(req)) return true;
    if (req.user.rol !== 'recepcion') return false;
    const [r] = await pool.query('SELECT puede_lab FROM usuarios WHERE id=? AND empresa_id=?', [req.user.id, req.user.empresa_id]);
    return !!(r[0] && r[0].puede_lab);
  }
  const captura = ah(async (req, res, next) => {
    if (!(await esLab(req))) return res.status(403).json({ ok: false, error: 'No tienes permiso de laboratorio' });
    next();
  });

  async function tx(fn, res) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const out = await fn(conn);
      await conn.commit();
      res.json({ ok: true, ...(out || {}) });
    } catch (e) {
      await conn.rollback();
      res.status(400).json({ ok: false, error: e.message });
    } finally { conn.release(); }
  }

  function edadTxt(f) {
    if (!f) return '';
    const n = new Date(f + 'T00:00:00Z'); if (isNaN(n)) return '';
    const h = new Date();
    let m = (h.getUTCFullYear() - n.getUTCFullYear()) * 12 + h.getUTCMonth() - n.getUTCMonth();
    if (h.getUTCDate() < n.getUTCDate()) m--;
    if (m < 1) return 'Menos de 1 mes';
    return m < 12 ? `${m} ${m === 1 ? 'mes' : 'meses'}` : `${Math.floor(m / 12)} ${Math.floor(m / 12) === 1 ? 'año' : 'años'}`;
  }

  const SEL_O = `SELECT o.*, DATE_FORMAT(o.created_at,'%Y-%m-%d %H:%i') AS creada,
      DATE_FORMAT(o.muestra_at,'%Y-%m-%dT%H:%i') AS muestra_txt,
      pa.nombre AS paciente_nombre, pa.especie, pa.raza, pa.sexo, pa.peso,
      DATE_FORMAT(pa.fecha_nacimiento,'%Y-%m-%d') AS fecha_nacimiento,
      c.nombre AS cliente_nombre, c.telefono AS cliente_telefono, v.nombre AS veterinario_nombre
    FROM lab_ordenes o JOIN pacientes pa ON pa.id=o.paciente_id JOIN clientes c ON c.id=pa.cliente_id
    LEFT JOIN usuarios v ON v.id=o.veterinario_id`;
  const ordenDe = async (db, id, eid) => (await db.query(`${SEL_O} WHERE o.id=? AND o.empresa_id=?`, [id, eid]))[0][0] || null;

  const SEL_R = `SELECT r.id, r.orden_id, r.plantilla_id, r.version, r.estado, r.observaciones, r.interpretacion, r.motivo_enmienda,
      DATE_FORMAT(r.registrado_at,'%Y-%m-%d %H:%i') AS registrado, DATE_FORMAT(r.validado_at,'%Y-%m-%d %H:%i') AS validado,
      (r.pdf IS NOT NULL) AS tiene_pdf, p.nombre AS plantilla_nombre,
      ur.nombre AS registrado_por_n, uv.nombre AS validado_por_n
    FROM lab_resultados r JOIN lab_plantillas p ON p.id=r.plantilla_id
    LEFT JOIN usuarios ur ON ur.id=r.registrado_por LEFT JOIN usuarios uv ON uv.id=r.validado_por`;

  function mejorIntervalo(lista, pac) {
    const esp = norm(pac.especie), sx = norm(pac.sexo);
    let best = null, score = -1;
    for (const i of lista) {
      const ie = norm(i.especie), is = norm(i.sexo);
      if (ie && ie !== esp) continue;
      if (is && is !== sx) continue;
      const s = (ie ? 2 : 0) + (is ? 1 : 0);
      if (s > score) { best = i; score = s; }
    }
    return best;
  }

  // Guarda los valores de un resultado (reemplaza los anteriores del borrador) y marca fuera de rango
  async function guardarValores(conn, eid, resId, plantillaId, valores, pac) {
    const [params] = await conn.query('SELECT * FROM lab_params WHERE plantilla_id=? AND empresa_id=? AND activo=1 ORDER BY orden, id', [plantillaId, eid]);
    const [ints] = await conn.query('SELECT * FROM lab_intervalos WHERE empresa_id=? AND param_id IN (?)', [eid, params.length ? params.map((p) => p.id) : [0]]);
    const porId = new Map((Array.isArray(valores) ? valores : []).map((v) => [Number(v.param_id), v]));
    await conn.query('DELETE FROM lab_valores WHERE resultado_id=?', [resId]);
    let n = 0;
    for (const p of params) {
      const v = porId.get(p.id) || {};
      const est = ESTADOS_PARAM.includes(v.estado_param) ? v.estado_param : '';
      const raw = txt(v.valor, 2000);
      if (!raw && !est) continue;
      let vn = null, flag = '', rmin = null, rmax = null;
      const iv = mejorIntervalo(ints.filter((i) => i.param_id === p.id), pac);
      if (iv) { rmin = iv.min_val; rmax = iv.max_val; }
      if (p.tipo === 'numerico' && raw && !est) {
        vn = num(raw);
        if (vn === null) throw new Error(`Valor numérico inválido en "${p.nombre}"`);
        if (rmin !== null && vn < Number(rmin)) flag = 'bajo';
        else if (rmax !== null && vn > Number(rmax)) flag = 'alto';
      }
      await conn.query(
        `INSERT INTO lab_valores (resultado_id, param_id, seccion, nombre, unidad, tipo, valor_txt, valor_num, ref_min, ref_max, flag, estado_param, orden)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [resId, p.id, p.seccion, p.nombre, p.unidad, p.tipo, est ? '' : raw, vn, rmin, rmax, flag, est, p.orden]);
      n++;
    }
    if (!n) throw new Error('Registra al menos un valor');
  }

  async function pacDeOrden(db, ordenId, eid) {
    const o = await ordenDe(db, ordenId, eid); if (!o) throw new Error('Orden no encontrada');
    return o;
  }

  async function construirPdf(db, resId, eid) {
    const [[r]] = await db.query(`${SEL_R} WHERE r.id=? AND r.empresa_id=?`, [resId, eid]);
    if (!r) throw new Error('Resultado no encontrado');
    const o = await pacDeOrden(db, r.orden_id, eid);
    o.edad = edadTxt(o.fecha_nacimiento);
    const [[em]] = await db.query('SELECT nombre_clinica, direccion, telefono, email FROM empresas WHERE id=?', [eid]);
    const [valores] = await db.query('SELECT * FROM lab_valores WHERE resultado_id=? ORDER BY orden, id', [resId]);
    return pdfLab({ clinica: em || {}, orden: o, resultado: r, valores });
  }

  const cambiarEstadoOrden = (db, id, estado, desde) =>
    db.query('UPDATE lab_ordenes SET estado=? WHERE id=? AND estado IN (?)', [estado, id, desde]);

  // ══ Configuración (propietario) ═══════════════════════════════
  app.get('/api/lab/config', verificarToken, admin, ah(async (req, res) => {
    const eid = req.user.empresa_id;
    const [plantillas] = await pool.query('SELECT * FROM lab_plantillas WHERE empresa_id=? ORDER BY nombre', [eid]);
    const [params] = await pool.query('SELECT * FROM lab_params WHERE empresa_id=? ORDER BY plantilla_id, orden, id', [eid]);
    const [ints] = await pool.query('SELECT * FROM lab_intervalos WHERE empresa_id=? ORDER BY especie, sexo', [eid]);
    const [catalogo] = await pool.query(
      `SELECT c.*, p.nombre AS plantilla_nombre FROM lab_catalogo c LEFT JOIN lab_plantillas p ON p.id=c.plantilla_id
       WHERE c.empresa_id=? ORDER BY c.categoria, c.nombre`, [eid]);
    const [personal] = await pool.query(`SELECT id, nombre, email, puede_lab FROM usuarios WHERE empresa_id=? AND rol='recepcion' AND activo=1`, [eid]);
    res.json({
      ok: true, catalogo, personal,
      plantillas: plantillas.map((pl) => ({ ...pl, params: params.filter((p) => p.plantilla_id === pl.id).map((p) => ({ ...p, intervalos: ints.filter((i) => i.param_id === p.id) })) })),
    });
  }));

  const P = (s, n, u = '', t = 'numerico') => [s, n, u, t];
  const NEU = ['Neutrófilos', 'Linfocitos', 'Monocitos', 'Eosinófilos', 'Basófilos'];
  const SEMILLA = {
    'Hemograma completo (CBC)': [
      P('Serie roja', 'Eritrocitos (RBC)', 'x10^6/µL'), P('Serie roja', 'Hemoglobina (HGB)', 'g/dL'), P('Serie roja', 'Hematocrito (HCT/PCV)', '%'),
      P('Índices eritrocitarios', 'VCM / MCV', 'fL'), P('Índices eritrocitarios', 'HCM / MCH', 'pg'), P('Índices eritrocitarios', 'CHCM / MCHC', 'g/dL'), P('Índices eritrocitarios', 'RDW (opcional)', '%'),
      P('Serie blanca', 'Leucocitos totales (WBC)', 'x10^3/µL'),
      ...NEU.flatMap((n) => [P('Diferencial', `${n} (%)`, '%'), P('Diferencial', `${n} (absoluto)`, 'x10^3/µL')]),
      P('Plaquetas', 'Plaquetas (PLT)', 'x10^3/µL'), P('Plaquetas', 'VPM / MPV (opcional)', 'fL'),
      P('Complementario', 'Reticulocitos (%)', '%'), P('Complementario', 'Reticulocitos (absoluto)', 'x10^3/µL'), P('Complementario', 'Proteína total (si se midió)', 'g/dL'),
      P('Morfología y frotis', 'Morfología eritrocitaria', '', 'texto'), P('Morfología y frotis', 'Morfología leucocitaria', '', 'texto'), P('Morfología y frotis', 'Morfología plaquetaria', '', 'texto'),
      P('Morfología y frotis', 'Hallazgos de frotis manual (agregados plaquetarios, hemoparásitos)', '', 'texto'), P('Morfología y frotis', 'Comentarios del laboratorista', '', 'texto'),
    ],
    'Bioquímica sanguínea': [
      P('Metabolismo', 'Glucosa (GLU)', 'mg/dL'),
      P('Función renal', 'Urea / BUN', 'mg/dL'), P('Función renal', 'Creatinina (CREA)', 'mg/dL'),
      P('Proteínas', 'Proteínas totales (TP)', 'g/dL'), P('Proteínas', 'Albúmina (ALB)', 'g/dL'), P('Proteínas', 'Globulinas (GLOB)', 'g/dL'),
      P('Hepático', 'ALT', 'U/L'), P('Hepático', 'AST', 'U/L'), P('Hepático', 'Fosfatasa alcalina (ALP)', 'U/L'), P('Hepático', 'GGT', 'U/L'), P('Hepático', 'Bilirrubina total', 'mg/dL'),
      P('Minerales y electrolitos', 'Calcio', 'mg/dL'), P('Minerales y electrolitos', 'Fósforo', 'mg/dL'), P('Minerales y electrolitos', 'Sodio', 'mEq/L'),
      P('Minerales y electrolitos', 'Potasio', 'mEq/L'), P('Minerales y electrolitos', 'Cloro', 'mEq/L'),
    ],
    'Resultado libre (texto)': [P('Resultado', 'Resultado', '', 'texto')],
  };
  const CAT_SEMILLA = [
    ['Hemograma completo (CBC)', 'Hematología', 'Hemograma completo (CBC)', 'Sangre con EDTA'], ['Hemograma básico', 'Hematología', 'Hemograma completo (CBC)', 'Sangre con EDTA'],
    ['Reticulocitos', 'Hematología', 'Hemograma completo (CBC)', 'Sangre con EDTA'], ['Frotis sanguíneo / diferencial manual', 'Hematología', 'Hemograma completo (CBC)', 'Sangre con EDTA'],
    ['Perfil renal', 'Bioquímica', 'Bioquímica sanguínea', 'Suero'], ['Perfil hepático', 'Bioquímica', 'Bioquímica sanguínea', 'Suero'],
    ['Glucosa', 'Bioquímica', 'Bioquímica sanguínea', 'Suero'], ['Proteínas', 'Bioquímica', 'Bioquímica sanguínea', 'Suero'],
    ['Electrolitos', 'Bioquímica', 'Bioquímica sanguínea', 'Suero'], ['Panel bioquímico completo', 'Bioquímica', 'Bioquímica sanguínea', 'Suero'],
    ['Urianálisis (físico, químico y sedimento)', 'Urianálisis', 'Resultado libre (texto)', 'Orina'],
    ['Examen coproparasitario', 'Coprología', 'Resultado libre (texto)', 'Heces'], ['Pruebas fecales seleccionadas', 'Coprología', 'Resultado libre (texto)', 'Heces'],
    ['Prueba rápida', 'Otros', 'Resultado libre (texto)', ''], ['Citología', 'Otros', 'Resultado libre (texto)', ''], ['Histopatología', 'Otros', 'Resultado libre (texto)', 'Tejido'],
  ];
  // Crea las plantillas y el catálogo iniciales SIN intervalos de referencia (los configura la clínica)
  app.post('/api/lab/semilla', verificarToken, admin, (req, res) => tx(async (conn) => {
    const eid = req.user.empresa_id, ids = {};
    for (const [nombre, params] of Object.entries(SEMILLA)) {
      const [ex] = await conn.query('SELECT id FROM lab_plantillas WHERE empresa_id=? AND nombre=?', [eid, nombre]);
      if (ex.length) { ids[nombre] = ex[0].id; continue; }
      const [r] = await conn.query('INSERT INTO lab_plantillas (empresa_id, nombre) VALUES (?,?)', [eid, nombre]);
      ids[nombre] = r.insertId;
      let o = 0;
      for (const [s, n, u, t] of params) await conn.query('INSERT INTO lab_params (empresa_id, plantilla_id, seccion, nombre, unidad, tipo, orden) VALUES (?,?,?,?,?,?,?)', [eid, r.insertId, s, n, u, t, o++]);
    }
    for (const [n, cat, pl, mu] of CAT_SEMILLA) {
      const [ex] = await conn.query('SELECT id FROM lab_catalogo WHERE empresa_id=? AND nombre=?', [eid, n]);
      if (!ex.length) await conn.query('INSERT INTO lab_catalogo (empresa_id, nombre, categoria, tipo_muestra, plantilla_id) VALUES (?,?,?,?,?)', [eid, n, cat, mu, ids[pl]]);
    }
    await audit(conn, req, 'semilla', 'lab_config', null, {});
    return {};
  }, res));

  app.post('/api/lab/plantillas', verificarToken, admin, ah(async (req, res) => {
    const nombre = txt((req.body || {}).nombre, 120);
    if (!nombre) return res.status(400).json({ ok: false, error: 'Indica el nombre' });
    const [r] = await pool.query('INSERT INTO lab_plantillas (empresa_id, nombre) VALUES (?,?)', [req.user.empresa_id, nombre]);
    await audit(pool, req, 'crear', 'lab_plantilla', r.insertId, { nombre });
    res.json({ ok: true, id: r.insertId });
  }));
  app.put('/api/lab/plantillas/:id', verificarToken, admin, ah(async (req, res) => {
    const b = req.body || {};
    const [r] = await pool.query('UPDATE lab_plantillas SET nombre=COALESCE(?,nombre), activo=COALESCE(?,activo) WHERE id=? AND empresa_id=?',
      [b.nombre ? txt(b.nombre, 120) : null, b.activo === undefined ? null : (b.activo ? 1 : 0), req.params.id, req.user.empresa_id]);
    if (!r.affectedRows) return res.status(404).json({ ok: false, error: 'No encontrada' });
    await audit(pool, req, 'editar', 'lab_plantilla', req.params.id, b);
    res.json({ ok: true });
  }));
  app.post('/api/lab/params', verificarToken, admin, ah(async (req, res) => {
    const b = req.body || {}, eid = req.user.empresa_id;
    const [pl] = await pool.query('SELECT id FROM lab_plantillas WHERE id=? AND empresa_id=?', [b.plantilla_id, eid]);
    if (!pl.length || !txt(b.nombre, 160) || !TIPOS.includes(b.tipo || 'numerico')) return res.status(400).json({ ok: false, error: 'Plantilla, nombre y tipo válidos son obligatorios' });
    const [[{ o }]] = await pool.query('SELECT COALESCE(MAX(orden),0)+1 AS o FROM lab_params WHERE plantilla_id=?', [b.plantilla_id]);
    const [r] = await pool.query('INSERT INTO lab_params (empresa_id, plantilla_id, seccion, nombre, unidad, tipo, orden) VALUES (?,?,?,?,?,?,?)',
      [eid, b.plantilla_id, txt(b.seccion, 80), txt(b.nombre, 160), txt(b.unidad, 40), b.tipo || 'numerico', o]);
    await audit(pool, req, 'crear', 'lab_param', r.insertId, b);
    res.json({ ok: true, id: r.insertId });
  }));
  app.put('/api/lab/params/:id', verificarToken, admin, ah(async (req, res) => {
    const b = req.body || {};
    const [r] = await pool.query('UPDATE lab_params SET nombre=COALESCE(?,nombre), unidad=COALESCE(?,unidad), seccion=COALESCE(?,seccion), activo=COALESCE(?,activo) WHERE id=? AND empresa_id=?',
      [b.nombre ? txt(b.nombre, 160) : null, b.unidad !== undefined ? txt(b.unidad, 40) : null, b.seccion !== undefined ? txt(b.seccion, 80) : null,
       b.activo === undefined ? null : (b.activo ? 1 : 0), req.params.id, req.user.empresa_id]);
    if (!r.affectedRows) return res.status(404).json({ ok: false, error: 'No encontrado' });
    await audit(pool, req, 'editar', 'lab_param', req.params.id, b);
    res.json({ ok: true });
  }));
  app.post('/api/lab/intervalos', verificarToken, admin, ah(async (req, res) => {
    const b = req.body || {}, eid = req.user.empresa_id, mn = num(b.min_val), mx = num(b.max_val);
    const [p] = await pool.query('SELECT id FROM lab_params WHERE id=? AND empresa_id=?', [b.param_id, eid]);
    if (!p.length) return res.status(400).json({ ok: false, error: 'Parámetro no válido' });
    if (mn === null && mx === null) return res.status(400).json({ ok: false, error: 'Indica el mínimo, el máximo o ambos' });
    if (mn !== null && mx !== null && mn > mx) return res.status(400).json({ ok: false, error: 'El mínimo no puede ser mayor que el máximo' });
    const [r] = await pool.query('INSERT INTO lab_intervalos (empresa_id, param_id, especie, sexo, min_val, max_val) VALUES (?,?,?,?,?,?)',
      [eid, b.param_id, txt(b.especie, 50), txt(b.sexo, 10), mn, mx]);
    await audit(pool, req, 'crear', 'lab_intervalo', r.insertId, b);
    res.json({ ok: true, id: r.insertId });
  }));
  app.delete('/api/lab/intervalos/:id', verificarToken, admin, ah(async (req, res) => {
    const [r] = await pool.query('DELETE FROM lab_intervalos WHERE id=? AND empresa_id=?', [req.params.id, req.user.empresa_id]);
    if (!r.affectedRows) return res.status(404).json({ ok: false, error: 'No encontrado' });
    await audit(pool, req, 'eliminar', 'lab_intervalo', req.params.id, {});
    res.json({ ok: true });
  }));
  app.post('/api/lab/catalogo', verificarToken, admin, ah(async (req, res) => {
    const b = req.body || {}, eid = req.user.empresa_id;
    if (!txt(b.nombre, 150)) return res.status(400).json({ ok: false, error: 'Indica el nombre del examen' });
    let pl = null;
    if (b.plantilla_id) { const [x] = await pool.query('SELECT id FROM lab_plantillas WHERE id=? AND empresa_id=?', [b.plantilla_id, eid]); if (!x.length) return res.status(400).json({ ok: false, error: 'Plantilla no válida' }); pl = x[0].id; }
    const [r] = await pool.query('INSERT INTO lab_catalogo (empresa_id, nombre, categoria, especies, tipo_muestra, instrucciones, plantilla_id) VALUES (?,?,?,?,?,?,?)',
      [eid, txt(b.nombre, 150), txt(b.categoria, 60), txt(b.especies, 120), txt(b.tipo_muestra, 80), txt(b.instrucciones, 255), pl]);
    await audit(pool, req, 'crear', 'lab_catalogo', r.insertId, { nombre: b.nombre });
    res.json({ ok: true, id: r.insertId });
  }));
  app.put('/api/lab/catalogo/:id', verificarToken, admin, ah(async (req, res) => {
    const b = req.body || {};
    const [r] = await pool.query(
      `UPDATE lab_catalogo SET nombre=COALESCE(?,nombre), categoria=COALESCE(?,categoria), tipo_muestra=COALESCE(?,tipo_muestra),
         plantilla_id=COALESCE(?,plantilla_id), activo=COALESCE(?,activo) WHERE id=? AND empresa_id=?`,
      [b.nombre ? txt(b.nombre, 150) : null, b.categoria !== undefined ? txt(b.categoria, 60) : null, b.tipo_muestra !== undefined ? txt(b.tipo_muestra, 80) : null,
       b.plantilla_id || null, b.activo === undefined ? null : (b.activo ? 1 : 0), req.params.id, req.user.empresa_id]);
    if (!r.affectedRows) return res.status(404).json({ ok: false, error: 'No encontrado' });
    await audit(pool, req, 'editar', 'lab_catalogo', req.params.id, b);
    res.json({ ok: true });
  }));
  app.put('/api/lab/permiso/:usuario_id', verificarToken, admin, ah(async (req, res) => {
    const [r] = await pool.query(`UPDATE usuarios SET puede_lab=? WHERE id=? AND empresa_id=? AND rol='recepcion'`,
      [(req.body || {}).puede_lab ? 1 : 0, req.params.usuario_id, req.user.empresa_id]);
    if (!r.affectedRows) return res.status(404).json({ ok: false, error: 'Cuenta no encontrada' });
    await audit(pool, req, 'permiso_lab', 'usuario', req.params.usuario_id, req.body || {});
    res.json({ ok: true });
  }));

  // ══ Lectura para captura / órdenes ═══════════════════════════
  app.get('/api/lab/catalogo', verificarToken, clinico, ah(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM lab_catalogo WHERE empresa_id=? AND activo=1 ORDER BY categoria, nombre', [req.user.empresa_id]);
    res.json({ ok: true, catalogo: rows });
  }));
  app.get('/api/lab/plantillas', verificarToken, captura, ah(async (req, res) => {
    const [rows] = await pool.query('SELECT id, nombre FROM lab_plantillas WHERE empresa_id=? AND activo=1 ORDER BY nombre', [req.user.empresa_id]);
    res.json({ ok: true, plantillas: rows });
  }));
  // Parámetros de una plantilla con el intervalo que corresponde a ESTE paciente (especie / sexo)
  app.get('/api/lab/plantillas/:id', verificarToken, captura, ah(async (req, res) => {
    const eid = req.user.empresa_id;
    const [[pl]] = await pool.query('SELECT id, nombre FROM lab_plantillas WHERE id=? AND empresa_id=?', [req.params.id, eid]);
    if (!pl) return res.status(404).json({ ok: false, error: 'Plantilla no encontrada' });
    const [pr] = await pool.query('SELECT * FROM lab_params WHERE plantilla_id=? AND empresa_id=? AND activo=1 ORDER BY orden, id', [pl.id, eid]);
    const [[pac]] = await pool.query('SELECT especie, sexo FROM pacientes WHERE id=? AND empresa_id=?', [req.query.paciente_id || 0, eid]);
    const [ints] = await pool.query('SELECT * FROM lab_intervalos WHERE empresa_id=? AND param_id IN (?)', [eid, pr.length ? pr.map((p) => p.id) : [0]]);
    pl.params = pr.map((p) => {
      const iv = pac ? mejorIntervalo(ints.filter((i) => i.param_id === p.id), pac) : null;
      return { id: p.id, seccion: p.seccion, nombre: p.nombre, unidad: p.unidad, tipo: p.tipo, ref_min: iv ? iv.min_val : null, ref_max: iv ? iv.max_val : null };
    });
    res.json({ ok: true, plantilla: pl });
  }));

  // ══ Órdenes ══════════════════════════════════════════════════
  app.post('/api/lab/ordenes', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const b = req.body || {}, eid = req.user.empresa_id;
    const [pa] = await conn.query('SELECT id FROM pacientes WHERE id=? AND empresa_id=?', [b.paciente_id, eid]);
    if (!pa.length) throw new Error('Paciente no válido');
    let historiaId = null;
    if (b.historia_id) {
      const [h] = await conn.query('SELECT id FROM historias WHERE id=? AND empresa_id=? AND paciente_id=?', [b.historia_id, eid, b.paciente_id]);
      if (!h.length) throw new Error('La consulta no corresponde a este paciente');
      historiaId = h[0].id;
    }
    const ids = [...new Set((Array.isArray(b.items) ? b.items : []).map(Number).filter(Boolean))];
    if (!ids.length) throw new Error('Selecciona al menos un examen');
    const [cat] = await conn.query('SELECT * FROM lab_catalogo WHERE id IN (?) AND empresa_id=? AND activo=1', [ids, eid]);
    if (cat.length !== ids.length) throw new Error('Algún examen ya no está disponible en el catálogo');
    const [[{ n }]] = await conn.query('SELECT COALESCE(MAX(numero),0)+1 AS n FROM lab_ordenes WHERE empresa_id=? FOR UPDATE', [eid]);
    const [ins] = await conn.query(
      `INSERT INTO lab_ordenes (empresa_id, numero, paciente_id, historia_id, veterinario_id, prioridad, motivo, diagnostico_presuntivo, instrucciones, muestra_tipo, created_by, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,${AHORA})`,
      [eid, n, b.paciente_id, historiaId, req.user.id, b.prioridad === 'urgente' ? 'urgente' : 'normal', txt(b.motivo, 2000), txt(b.diagnostico_presuntivo, 2000),
       txt(b.instrucciones, 255), cat[0].tipo_muestra || '', req.user.id]);
    for (const c of cat) await conn.query('INSERT INTO lab_orden_items (empresa_id, orden_id, catalogo_id, nombre, plantilla_id) VALUES (?,?,?,?,?)', [eid, ins.insertId, c.id, c.nombre, c.plantilla_id]);
    await audit(conn, req, 'crear', 'lab_orden', ins.insertId, { numero: n, paciente_id: b.paciente_id, examenes: cat.map((c) => c.nombre) });
    return { id: ins.insertId, numero: n };
  }, res));

  app.get('/api/lab/ordenes', verificarToken, todos, ah(async (req, res) => {
    const p = [req.user.empresa_id]; let f = '';
    if (req.query.estado) { f += ' AND o.estado=?'; p.push(req.query.estado); }
    if (req.query.paciente_id) { f += ' AND o.paciente_id=?'; p.push(req.query.paciente_id); }
    const q = txt(req.query.q, 60);
    if (q) { f += ' AND (pa.nombre LIKE ? OR c.nombre LIKE ? OR o.numero=?)'; p.push(`%${q}%`, `%${q}%`, parseInt(q) || 0); }
    const [rows] = await pool.query(
      `SELECT o.id, o.numero, o.estado, o.prioridad, o.paciente_id, o.compartible, DATE_FORMAT(o.created_at,'%Y-%m-%d %H:%i') AS creada,
              pa.nombre AS paciente_nombre, pa.especie, c.nombre AS cliente_nombre, v.nombre AS veterinario_nombre,
              (SELECT GROUP_CONCAT(i.nombre SEPARATOR ', ') FROM lab_orden_items i WHERE i.orden_id=o.id) AS examenes
       FROM lab_ordenes o JOIN pacientes pa ON pa.id=o.paciente_id JOIN clientes c ON c.id=pa.cliente_id LEFT JOIN usuarios v ON v.id=o.veterinario_id
       WHERE o.empresa_id=?${f} ORDER BY o.id DESC LIMIT 300`, p);
    res.json({ ok: true, ordenes: rows });
  }));

  app.get('/api/lab/paciente/:id', verificarToken, todos, ah(async (req, res) => {
    const eid = req.user.empresa_id;
    const [[pa]] = await pool.query(
      `SELECT pa.id, pa.nombre, pa.especie, c.nombre AS cliente_nombre FROM pacientes pa JOIN clientes c ON c.id=pa.cliente_id WHERE pa.id=? AND pa.empresa_id=?`, [req.params.id, eid]);
    if (!pa) return res.status(404).json({ ok: false, error: 'Paciente no encontrado' });
    const [rows] = await pool.query(
      `SELECT o.id, o.numero, o.estado, o.prioridad, DATE_FORMAT(o.created_at,'%Y-%m-%d %H:%i') AS creada,
              (SELECT GROUP_CONCAT(i.nombre SEPARATOR ', ') FROM lab_orden_items i WHERE i.orden_id=o.id) AS examenes
       FROM lab_ordenes o WHERE o.empresa_id=? AND o.paciente_id=? ORDER BY o.id DESC`, [eid, pa.id]);
    res.json({ ok: true, paciente: pa, ordenes: rows });
  }));

  app.get('/api/lab/ordenes/:id', verificarToken, todos, ah(async (req, res) => {
    const eid = req.user.empresa_id;
    const o = await ordenDe(pool, req.params.id, eid);
    if (!o) return res.status(404).json({ ok: false, error: 'Orden no encontrada' });
    const cap = await esLab(req);
    const [items] = await pool.query('SELECT id, nombre, plantilla_id FROM lab_orden_items WHERE orden_id=?', [o.id]);
    const base = { ok: true, puede_capturar: cap, clinico: esClin(req) };
    if (!cap) { // recepción sin permiso: solo ve estado y disponibilidad
      const { id, numero, estado, prioridad, paciente_nombre, especie, cliente_nombre, creada, veterinario_nombre, paciente_id } = o;
      return res.json({ ...base, orden: { id, numero, estado, prioridad, paciente_nombre, especie, cliente_nombre, creada, veterinario_nombre, paciente_id }, items, resultados: [], adjuntos: [] });
    }
    const [resultados] = await pool.query(`${SEL_R} WHERE r.orden_id=? AND r.empresa_id=? ORDER BY r.plantilla_id, r.version DESC`, [o.id, eid]);
    const [valores] = resultados.length ? await pool.query('SELECT * FROM lab_valores WHERE resultado_id IN (?) ORDER BY orden, id', [resultados.map((r) => r.id)]) : [[]];
    const [adjuntos] = await pool.query(
      `SELECT a.id, a.nombre, a.tipo, a.url, a.descripcion, DATE_FORMAT(a.created_at,'%Y-%m-%d %H:%i') AS fecha, u.nombre AS usuario
       FROM lab_adjuntos a LEFT JOIN usuarios u ON u.id=a.usuario_id WHERE a.orden_id=? AND a.empresa_id=? ORDER BY a.id`, [o.id, eid]);
    res.json({ ...base, orden: o, items, resultados: resultados.map((r) => ({ ...r, valores: valores.filter((v) => v.resultado_id === r.id) })), adjuntos });
  }));

  app.put('/api/lab/ordenes/:id/muestra', verificarToken, captura, (req, res) => tx(async (conn) => {
    const b = req.body || {}, eid = req.user.empresa_id;
    const o = await pacDeOrden(conn, req.params.id, eid);
    if (o.estado === 'cancelada') throw new Error('La orden está cancelada');
    const fh = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(String(b.fecha_hora || ''));
    await conn.query(
      `UPDATE lab_ordenes SET muestra_tipo=?, muestra_at=?, muestra_sitio=?, muestra_recolector=?, muestra_recipiente=?, muestra_obs=? WHERE id=?`,
      [txt(b.tipo, 80), fh ? `${fh[1]} ${fh[2]}:00` : null, txt(b.sitio, 80), txt(b.recolector, 80), txt(b.recipiente, 80), txt(b.obs, 255), o.id]);
    await cambiarEstadoOrden(conn, o.id, 'muestra_tomada', ['solicitada']);
    await audit(conn, req, 'muestra', 'lab_orden', o.id, b);
    return {};
  }, res));

  app.put('/api/lab/ordenes/:id/estado', verificarToken, captura, (req, res) => tx(async (conn) => {
    const b = req.body || {}, eid = req.user.empresa_id;
    const o = await pacDeOrden(conn, req.params.id, eid);
    if (b.estado === 'en_proceso') {
      if (!['solicitada', 'muestra_tomada'].includes(o.estado)) throw new Error('La orden ya avanzó de esa etapa');
      await conn.query(`UPDATE lab_ordenes SET estado='en_proceso' WHERE id=?`, [o.id]);
    } else if (b.estado === 'entregada') {
      if (!esClin(req)) throw new Error('Solo el veterinario o propietario puede marcarla como entregada');
      if (o.estado !== 'validada') throw new Error('Solo se entrega una orden con informe validado');
      await conn.query(`UPDATE lab_ordenes SET estado='entregada' WHERE id=?`, [o.id]);
    } else if (b.estado === 'cancelada') {
      if (!esClin(req)) throw new Error('Solo el veterinario o propietario puede cancelar');
      const m = txt(b.motivo, 255);
      if (m.length < 3) throw new Error('El motivo de la cancelación es obligatorio');
      if (['validada', 'entregada', 'cancelada'].includes(o.estado)) throw new Error('No se puede cancelar una orden en este estado');
      await conn.query(`UPDATE lab_ordenes SET estado='cancelada', motivo_cancelacion=? WHERE id=?`, [m, o.id]);
    } else throw new Error('Estado no permitido');
    await audit(conn, req, 'estado', 'lab_orden', o.id, b);
    return {};
  }, res));

  app.put('/api/lab/ordenes/:id/compartir', verificarToken, clinico, ah(async (req, res) => {
    const [r] = await pool.query('UPDATE lab_ordenes SET compartible=? WHERE id=? AND empresa_id=?', [(req.body || {}).compartible ? 1 : 0, req.params.id, req.user.empresa_id]);
    if (!r.affectedRows) return res.status(404).json({ ok: false, error: 'Orden no encontrada' });
    await audit(pool, req, 'compartir', 'lab_orden', req.params.id, req.body || {});
    res.json({ ok: true });
  }));

  // ══ Resultados ═══════════════════════════════════════════════
  app.post('/api/lab/ordenes/:id/resultados', verificarToken, captura, (req, res) => tx(async (conn) => {
    const b = req.body || {}, eid = req.user.empresa_id;
    const o = await pacDeOrden(conn, req.params.id, eid);
    if (o.estado === 'cancelada') throw new Error('La orden está cancelada');
    const [pl] = await conn.query('SELECT id FROM lab_plantillas WHERE id=? AND empresa_id=? AND activo=1', [b.plantilla_id, eid]);
    if (!pl.length) throw new Error('Plantilla no válida');
    const [dup] = await conn.query(`SELECT id FROM lab_resultados WHERE orden_id=? AND plantilla_id=? AND estado IN ('borrador','validado')`, [o.id, pl[0].id]);
    if (dup.length) throw new Error('Ya existe un resultado para esta plantilla. Edita el borrador o crea una enmienda.');
    const [ins] = await conn.query(
      `INSERT INTO lab_resultados (empresa_id, orden_id, plantilla_id, version, estado, observaciones, interpretacion, registrado_por, registrado_at)
       VALUES (?,?,?,1,'borrador',?,?,?,${AHORA})`,
      [eid, o.id, pl[0].id, txt(b.observaciones, 4000), esClin(req) ? txt(b.interpretacion, 4000) : '', req.user.id]);
    await guardarValores(conn, eid, ins.insertId, pl[0].id, b.valores, o);
    await cambiarEstadoOrden(conn, o.id, esClin(req) ? 'resultados_cargados' : 'pendiente_revision', ['solicitada', 'muestra_tomada', 'en_proceso', 'resultados_cargados', 'pendiente_revision']);
    if (!esClin(req) && o.veterinario_id) await notificar(conn, eid, { usuario_id: o.veterinario_id, tipo: 'lab_revision', titulo: 'Resultados por validar', detalle: `Orden ${String(o.numero).padStart(5, '0')} · ${o.paciente_nombre}`, ref_tipo: 'lab_orden', ref_id: o.id });
    await audit(conn, req, 'resultado', 'lab_orden', o.id, { resultado_id: ins.insertId, plantilla_id: pl[0].id });
    return { id: ins.insertId };
  }, res));

  app.put('/api/lab/resultados/:id', verificarToken, captura, (req, res) => tx(async (conn) => {
    const b = req.body || {}, eid = req.user.empresa_id;
    const [[r]] = await conn.query('SELECT id, orden_id, plantilla_id, estado FROM lab_resultados WHERE id=? AND empresa_id=? FOR UPDATE', [req.params.id, eid]);
    if (!r) throw new Error('Resultado no encontrado');
    if (r.estado !== 'borrador') throw new Error('Un resultado validado no se modifica: crea una enmienda');
    const o = await pacDeOrden(conn, r.orden_id, eid);
    await conn.query('UPDATE lab_resultados SET observaciones=?, interpretacion=IF(?, ?, interpretacion) WHERE id=?',
      [txt(b.observaciones, 4000), esClin(req) ? 1 : 0, txt(b.interpretacion, 4000), r.id]);
    await guardarValores(conn, eid, r.id, r.plantilla_id, b.valores, o);
    await audit(conn, req, 'editar_borrador', 'lab_resultado', r.id, {});
    return {};
  }, res));

  app.put('/api/lab/resultados/:id/validar', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const eid = req.user.empresa_id;
    const [[r]] = await conn.query('SELECT id, orden_id, plantilla_id, estado FROM lab_resultados WHERE id=? AND empresa_id=? FOR UPDATE', [req.params.id, eid]);
    if (!r) throw new Error('Resultado no encontrado');
    if (r.estado !== 'borrador') throw new Error('Este resultado ya fue validado');
    const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM lab_valores WHERE resultado_id=?', [r.id]);
    if (!n) throw new Error('El resultado no tiene valores');
    await conn.query(`UPDATE lab_resultados SET estado='validado', validado_por=?, validado_at=${AHORA} WHERE id=?`, [req.user.id, r.id]);
    await conn.query(`UPDATE lab_resultados SET estado='reemplazado' WHERE orden_id=? AND plantilla_id=? AND estado='validado' AND id<>?`, [r.orden_id, r.plantilla_id, r.id]);
    const buf = await construirPdf(conn, r.id, eid);
    await conn.query('UPDATE lab_resultados SET pdf=?, pdf_hash=? WHERE id=?', [buf, sha256(buf), r.id]);
    await cambiarEstadoOrden(conn, r.orden_id, 'validada', ['solicitada', 'muestra_tomada', 'en_proceso', 'resultados_cargados', 'pendiente_revision', 'entregada']);
    await audit(conn, req, 'validar', 'lab_resultado', r.id, { orden_id: r.orden_id });
    return {};
  }, res));

  // Enmienda: copia el resultado validado a un nuevo borrador (versión + 1) con motivo; el anterior se conserva
  app.post('/api/lab/resultados/:id/enmendar', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const eid = req.user.empresa_id, motivo = txt((req.body || {}).motivo, 255);
    if (motivo.length < 3) throw new Error('El motivo de la enmienda es obligatorio');
    const [[r]] = await conn.query('SELECT id, orden_id, plantilla_id, estado, observaciones, interpretacion FROM lab_resultados WHERE id=? AND empresa_id=? FOR UPDATE', [req.params.id, eid]);
    if (!r) throw new Error('Resultado no encontrado');
    if (r.estado !== 'validado') throw new Error('Solo se enmienda un resultado validado vigente');
    const [[{ v }]] = await conn.query('SELECT MAX(version)+1 AS v FROM lab_resultados WHERE orden_id=? AND plantilla_id=?', [r.orden_id, r.plantilla_id]);
    const [ins] = await conn.query(
      `INSERT INTO lab_resultados (empresa_id, orden_id, plantilla_id, version, estado, observaciones, interpretacion, motivo_enmienda, registrado_por, registrado_at)
       VALUES (?,?,?,?,'borrador',?,?,?,?,${AHORA})`, [eid, r.orden_id, r.plantilla_id, v, r.observaciones, r.interpretacion, motivo, req.user.id]);
    await conn.query(
      `INSERT INTO lab_valores (resultado_id, param_id, seccion, nombre, unidad, tipo, valor_txt, valor_num, ref_min, ref_max, flag, estado_param, orden)
       SELECT ?, param_id, seccion, nombre, unidad, tipo, valor_txt, valor_num, ref_min, ref_max, flag, estado_param, orden FROM lab_valores WHERE resultado_id=?`, [ins.insertId, r.id]);
    await audit(conn, req, 'enmendar', 'lab_resultado', r.id, { nuevo: ins.insertId, version: v, motivo });
    return { id: ins.insertId };
  }, res));

  app.get('/api/lab/resultados/:id/pdf', verificarToken, captura, ah(async (req, res) => {
    const eid = req.user.empresa_id;
    const [[r]] = await pool.query('SELECT id, estado, pdf FROM lab_resultados WHERE id=? AND empresa_id=?', [req.params.id, eid]);
    if (!r) return res.status(404).json({ ok: false, error: 'Resultado no encontrado' });
    const buf = r.pdf || await construirPdf(pool, r.id, eid); // borrador: se genera al vuelo con marca "NO VALIDADO"
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="laboratorio-${r.id}.pdf"`);
    res.send(buf);
  }));

  // ══ Adjuntos (PDF / JPG / PNG) — nunca se reemplazan ni cuentan como resultado validado ══
  const up = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_MB * 1024 * 1024 },
    fileFilter: (req, f, cb) => cb(null, ['application/pdf', 'image/jpeg', 'image/png'].includes(f.mimetype)) });
  const subirArchivo = (req, res, next) => up.single('archivo')(req, res, (err) => {
    if (err) return res.status(400).json({ ok: false, error: err.code === 'LIMIT_FILE_SIZE' ? `El archivo supera ${MAX_MB} MB` : err.message });
    next();
  });
  app.post('/api/lab/ordenes/:id/adjuntos', verificarToken, captura, subirArchivo, ah(async (req, res) => {
    const eid = req.user.empresa_id;
    if (!req.file) return res.status(400).json({ ok: false, error: 'Archivo no permitido (solo PDF, JPG o PNG)' });
    const o = await ordenDe(pool, req.params.id, eid);
    if (!o) return res.status(404).json({ ok: false, error: 'Orden no encontrada' });
    const r = await new Promise((ok, ko) => {
      const s = cloudinary.uploader.upload_stream({ folder: 'vetcore/laboratorio', resource_type: req.file.mimetype === 'application/pdf' ? 'raw' : 'image' }, (e, x) => e ? ko(e) : ok(x));
      s.end(req.file.buffer);
    });
    const [ins] = await pool.query(
      `INSERT INTO lab_adjuntos (empresa_id, orden_id, paciente_id, nombre, tipo, url, descripcion, usuario_id, created_at) VALUES (?,?,?,?,?,?,?,?,${AHORA})`,
      [eid, o.id, o.paciente_id, txt(req.file.originalname, 200), req.file.mimetype, r.secure_url, txt(req.body.descripcion, 255), req.user.id]);
    await audit(pool, req, 'adjuntar', 'lab_orden', o.id, { adjunto_id: ins.insertId, nombre: req.file.originalname });
    res.json({ ok: true, id: ins.insertId });
  }));
};
