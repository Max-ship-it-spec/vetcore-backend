// ══════════════════════════════════════════════════════════════
// CONSENTIMIENTOS INFORMADOS — biblioteca por clínica, versiones, generación, firma básica, PDF
// La firma dibujada se describe como "firma manuscrita digitalizada": NO es firma electrónica certificada.
// ══════════════════════════════════════════════════════════════
const { pdfConsent, sha256 } = require('./pdf');

module.exports = function ({ app, pool, verificarToken, requireRoles, audit, ah }) {
  const TZ_H = Math.trunc(Number(process.env.CLINIC_TZ_OFFSET_HOURS ?? 5)) || 0;
  const AHORA = `DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${TZ_H} HOUR)`;
  const todos = requireRoles('propietario', 'veterinario', 'recepcion');
  const clinico = requireRoles('propietario', 'veterinario');
  const admin = requireRoles('propietario');
  const esClin = (req) => ['propietario', 'veterinario'].includes(req.user.rol);
  const txt = (v, n) => String(v ?? '').trim().slice(0, n);
  const VARS = ['nombre_clinica', 'direccion_clinica', 'telefono_clinica', 'correo_clinica', 'nombre_propietario', 'identificacion_propietario', 'telefono',
    'correo_propietario', 'direccion_propietario', 'nombre_paciente', 'especie', 'raza', 'sexo', 'edad', 'peso', 'expediente', 'veterinario', 'fecha', 'procedimiento'];
  const DOC_COLS = `id, empresa_id, numero, paciente_id, cliente_id, historia_id, plantilla_id, version_id, procedimiento, estado, campos_json, contenido_final,
    contenido_hash, veterinario_id, firmante_nombre, firmante_identificacion, firmante_relacion, firma_tipo, firma_img, firmado_por, rechazo_obs, motivo_anulacion,
    reemplaza_a, (pdf IS NOT NULL) AS tiene_pdf,
    DATE_FORMAT(created_at,'%Y-%m-%d %H:%i') AS creado, DATE_FORMAT(firmado_at,'%d/%m/%Y %H:%i') AS fecha_firma, firma_ip`;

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
  const parse = (s, def) => { try { return s ? JSON.parse(s) : def; } catch (e) { return def; } };

  // ── Plantillas: validación y render ─────────────────────────
  function validarCampos(campos) {
    if (!Array.isArray(campos) || campos.length > 30) throw new Error('Campos inválidos (máximo 30)');
    const vistos = new Set();
    return campos.map((c) => {
      const key = String(c.key || '').trim().toLowerCase();
      if (!/^[a-z][a-z0-9_]{0,40}$/.test(key) || vistos.has(key)) throw new Error(`Clave de campo inválida o repetida: "${c.key}"`);
      vistos.add(key);
      if (!['texto', 'area', 'check'].includes(c.tipo)) throw new Error(`Tipo inválido en el campo "${key}"`);
      if (!txt(c.label, 200)) throw new Error(`El campo "${key}" necesita una etiqueta`);
      return { key, label: txt(c.label, 200), tipo: c.tipo, requerido: !!c.requerido && c.tipo !== 'check' };
    });
  }
  function desconocidas(contenido, campos) {
    const ok = new Set([...VARS, ...campos.map((c) => 'c.' + c.key)]);
    return [...new Set([...String(contenido).matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]))].filter((k) => !ok.has(k));
  }
  function render(contenido, vars, campos, valores) {
    return String(contenido || '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, k) => {
      if (k.startsWith('c.')) {
        const key = k.slice(2), def = campos.find((c) => c.key === key), v = valores[key];
        if (def && def.tipo === 'check') return v === true || v === '1' || v === 'true' ? '[X]' : '[ ]';
        return String(v ?? '').trim() || '________';
      }
      return vars[k] !== undefined && String(vars[k]).trim() ? String(vars[k]) : '________';
    });
  }
  const limpiarValores = (campos, v) => {
    const out = {};
    for (const c of campos) {
      const x = (v || {})[c.key];
      out[c.key] = c.tipo === 'check' ? (x === true || x === '1' || x === 'true') : txt(x, 2000);
    }
    return out;
  };
  const faltantes = (campos, valores, procedimiento) => [
    ...(procedimiento ? [] : ['Procedimiento']),
    ...campos.filter((c) => c.requerido && !String(valores[c.key] ?? '').trim()).map((c) => c.label),
  ];

  async function contexto(db, eid, pacienteId, vetId, procedimiento) {
    const [pr] = await db.query(
      `SELECT pa.id, pa.nombre, pa.especie, pa.raza, pa.sexo, pa.peso, pa.cliente_id, DATE_FORMAT(pa.fecha_nacimiento,'%Y-%m-%d') AS fnac,
              c.nombre AS cn, c.documento, c.telefono AS ctel, c.email AS cemail, c.direccion AS cdir
       FROM pacientes pa JOIN clientes c ON c.id=pa.cliente_id WHERE pa.id=? AND pa.empresa_id=?`, [pacienteId, eid]);
    const pa = pr[0]; if (!pa) throw new Error('Paciente no válido');
    const [em] = await db.query('SELECT nombre_clinica, direccion, telefono, email FROM empresas WHERE id=?', [eid]);
    const e = em[0] || {};
    const [vt] = vetId ? await db.query('SELECT nombre FROM usuarios WHERE id=?', [vetId]) : [[]];
    const hoy = (await db.query(`SELECT DATE_FORMAT(${AHORA},'%d/%m/%Y') AS h`))[0][0].h;
    return {
      pa, empresa: e,
      vars: {
        nombre_clinica: e.nombre_clinica, direccion_clinica: e.direccion, telefono_clinica: e.telefono, correo_clinica: e.email,
        nombre_propietario: pa.cn, identificacion_propietario: pa.documento, telefono: pa.ctel, correo_propietario: pa.cemail, direccion_propietario: pa.cdir,
        nombre_paciente: pa.nombre, especie: pa.especie, raza: pa.raza, sexo: pa.sexo, edad: edadTxt(pa.fnac), peso: pa.peso ? pa.peso + ' kg' : '',
        expediente: 'EXP-' + String(pa.id).padStart(5, '0'), veterinario: vt[0] ? vt[0].nombre : '', fecha: hoy, procedimiento,
      },
    };
  }

  const versionActual = async (db, plantillaId, eid) =>
    (await db.query('SELECT * FROM consent_plantilla_versiones WHERE plantilla_id=? AND empresa_id=? ORDER BY version DESC LIMIT 1', [plantillaId, eid]))[0][0] || null;

  // ── Biblioteca de plantillas ────────────────────────────────
  app.get('/api/consent/clinica', verificarToken, admin, ah(async (req, res) => {
    const [r] = await pool.query('SELECT nombre_clinica, direccion, telefono, email FROM empresas WHERE id=?', [req.user.empresa_id]);
    res.json({ ok: true, clinica: r[0] || {} });
  }));
  app.put('/api/consent/clinica', verificarToken, admin, ah(async (req, res) => {
    const b = req.body || {};
    await pool.query('UPDATE empresas SET direccion=?, telefono=?, email=? WHERE id=?', [txt(b.direccion, 200), txt(b.telefono, 40), txt(b.email, 120), req.user.empresa_id]);
    await audit(pool, req, 'editar', 'clinica_datos', req.user.empresa_id, b);
    res.json({ ok: true });
  }));

  app.get('/api/consent/plantillas', verificarToken, clinico, ah(async (req, res) => {
    const soloActivas = req.user.rol !== 'propietario' || req.query.activa === '1';
    const [pl] = await pool.query(`SELECT * FROM consent_plantillas WHERE empresa_id=?${soloActivas ? ' AND activa=1' : ''} ORDER BY nombre`, [req.user.empresa_id]);
    const out = [];
    for (const p of pl) {
      const v = await versionActual(pool, p.id, req.user.empresa_id);
      if (v) out.push({ id: p.id, nombre: p.nombre, activa: p.activa, version_id: v.id, version: v.version, titulo: v.titulo, contenido: v.contenido, campos: parse(v.campos_json, []) });
    }
    res.json({ ok: true, plantillas: out, variables: VARS });
  }));

  async function nuevaVersion(db, req, plantillaId, { titulo, contenido, campos }) {
    const cs = validarCampos(campos || []);
    if (!txt(titulo, 200) || !String(contenido || '').trim()) throw new Error('Título y contenido son obligatorios');
    const [[{ v }]] = await db.query('SELECT COALESCE(MAX(version),0)+1 AS v FROM consent_plantilla_versiones WHERE plantilla_id=?', [plantillaId]);
    await db.query(
      `INSERT INTO consent_plantilla_versiones (empresa_id, plantilla_id, version, titulo, contenido, campos_json, created_by, created_at) VALUES (?,?,?,?,?,?,?,${AHORA})`,
      [req.user.empresa_id, plantillaId, v, txt(titulo, 200), String(contenido).slice(0, 60000), JSON.stringify(cs), req.user.id]);
    return { version: v, desconocidas: desconocidas(contenido, cs) };
  }

  app.post('/api/consent/plantillas', verificarToken, admin, (req, res) => tx(async (conn) => {
    const b = req.body || {};
    if (!txt(b.nombre, 150)) throw new Error('Indica el nombre de la plantilla');
    const [r] = await conn.query('INSERT INTO consent_plantillas (empresa_id, nombre, activa, created_by) VALUES (?,?,0,?)', [req.user.empresa_id, txt(b.nombre, 150), req.user.id]);
    const info = await nuevaVersion(conn, req, r.insertId, b);
    await audit(conn, req, 'crear', 'consent_plantilla', r.insertId, { nombre: b.nombre });
    return { id: r.insertId, ...info };
  }, res));

  // Cambiar texto/campos crea una VERSIÓN nueva: los documentos ya generados conservan la suya
  app.put('/api/consent/plantillas/:id', verificarToken, admin, (req, res) => tx(async (conn) => {
    const b = req.body || {}, eid = req.user.empresa_id;
    const [[p]] = await conn.query('SELECT id FROM consent_plantillas WHERE id=? AND empresa_id=?', [req.params.id, eid]);
    if (!p) throw new Error('Plantilla no encontrada');
    if (b.nombre !== undefined || b.activa !== undefined)
      await conn.query('UPDATE consent_plantillas SET nombre=COALESCE(?,nombre), activa=COALESCE(?,activa) WHERE id=?',
        [b.nombre ? txt(b.nombre, 150) : null, b.activa === undefined ? null : (b.activa ? 1 : 0), p.id]);
    let info = {};
    if (b.contenido !== undefined) info = await nuevaVersion(conn, req, p.id, b);
    await audit(conn, req, 'editar', 'consent_plantilla', p.id, { nombre: b.nombre, activa: b.activa, nueva_version: info.version });
    return info;
  }, res));

  app.post('/api/consent/plantillas/:id/duplicar', verificarToken, admin, (req, res) => tx(async (conn) => {
    const eid = req.user.empresa_id;
    const [[p]] = await conn.query('SELECT nombre FROM consent_plantillas WHERE id=? AND empresa_id=?', [req.params.id, eid]);
    if (!p) throw new Error('Plantilla no encontrada');
    const v = await versionActual(conn, req.params.id, eid);
    const [r] = await conn.query('INSERT INTO consent_plantillas (empresa_id, nombre, activa, created_by) VALUES (?,?,0,?)', [eid, txt(p.nombre + ' (copia)', 150), req.user.id]);
    await nuevaVersion(conn, req, r.insertId, { titulo: v.titulo, contenido: v.contenido, campos: parse(v.campos_json, []) });
    await audit(conn, req, 'duplicar', 'consent_plantilla', r.insertId, { origen: req.params.id });
    return { id: r.insertId };
  }, res));

  // ── Plantillas iniciales (texto base: la clínica y su asesor legal deben revisarlo antes de activarlas) ──
  const CAMPOS_STD = [
    { key: 'descripcion', label: 'Descripción específica del procedimiento', tipo: 'area', requerido: true },
    { key: 'beneficios', label: 'Beneficios esperados', tipo: 'area', requerido: false },
    { key: 'riesgos', label: 'Riesgos y complicaciones particulares', tipo: 'area', requerido: true },
    { key: 'alternativas', label: 'Alternativas explicadas', tipo: 'area', requerido: true },
    { key: 'consecuencias', label: 'Consecuencias de no realizar el procedimiento', tipo: 'area', requerido: false },
    { key: 'instrucciones', label: 'Instrucciones y límites de la autorización', tipo: 'area', requerido: false },
    { key: 'costos', label: 'Estimación de costos y conceptos incluidos', tipo: 'texto', requerido: false },
    { key: 'observaciones', label: 'Observaciones', tipo: 'area', requerido: false },
    { key: 'ok_explicado', label: 'Se explicaron riesgos, alternativas y consecuencias', tipo: 'check', requerido: false },
    { key: 'ok_adicionales', label: 'Autoriza procedimientos adicionales indispensables si surgen durante el acto', tipo: 'check', requerido: false },
    { key: 'ok_costos', label: 'Autoriza el estimado económico indicado', tipo: 'check', requerido: false },
  ];
  const textoBase = (objeto, intro) => `## Datos del documento
Fecha: {{fecha}}  ·  Expediente: {{expediente}}
## Clínica
{{nombre_clinica}}  ·  {{direccion_clinica}}  ·  Tel. {{telefono_clinica}}  ·  {{correo_clinica}}
## Propietario / representante
Nombre: {{nombre_propietario}}  ·  Identificación: {{identificacion_propietario}}
Teléfono: {{telefono}}  ·  Correo: {{correo_propietario}}
## Paciente
Nombre: {{nombre_paciente}}  ·  Especie: {{especie}}  ·  Raza: {{raza}}  ·  Sexo: {{sexo}}  ·  Edad: {{edad}}  ·  Peso: {{peso}}
## ${objeto}
${intro}
Procedimiento / tratamiento: {{procedimiento}}
Veterinario responsable: {{veterinario}}
Descripción: {{c.descripcion}}
Beneficios esperados: {{c.beneficios}}
## Información explicada al propietario
Riesgos y complicaciones: {{c.riesgos}}
Alternativas: {{c.alternativas}}
Consecuencias de no realizarlo: {{c.consecuencias}}
{{c.ok_explicado}} Se me explicaron los riesgos, las alternativas y las consecuencias.
Instrucciones y límites de mi autorización: {{c.instrucciones}}
{{c.ok_adicionales}} Autorizo procedimientos adicionales indispensables si surgieran durante el acto.
## Autorización financiera (distinta del consentimiento clínico)
Estimación económica y conceptos incluidos: {{c.costos}}
{{c.ok_costos}} Autorizo el estimado económico indicado.
## Confirmación
Declaro que recibí la explicación, tuve la oportunidad de hacer preguntas y mi decisión es libre y voluntaria.
Observaciones: {{c.observaciones}}`;
  const SEMILLA = [
    ['Consentimiento para cirugía', 'Consentimiento informado para cirugía', 'Autorización de procedimiento quirúrgico', 'Autorizo al equipo veterinario a realizar el procedimiento quirúrgico descrito a mi mascota.'],
    ['Consentimiento para anestesia o sedación', 'Consentimiento informado para anestesia o sedación', 'Autorización de anestesia o sedación', 'Autorizo la anestesia o sedación de mi mascota para el procedimiento indicado, entendiendo que implica riesgos.'],
    ['Consentimiento para hospitalización', 'Consentimiento informado para hospitalización', 'Autorización de hospitalización', 'Autorizo el ingreso de mi mascota. Acepto las condiciones de ingreso y cuidados, y me comprometo a mantener un teléfono de contacto disponible.'],
    ['Consentimiento para procedimientos', 'Consentimiento informado para procedimientos', 'Autorización de procedimiento diagnóstico o terapéutico', 'Autorizo la realización del procedimiento diagnóstico o terapéutico descrito.'],
    ['Autorización de tratamiento', 'Autorización de tratamiento', 'Autorización de tratamiento', 'Autorizo el tratamiento indicado por el veterinario para mi mascota.'],
    ['Autorización de procedimientos adicionales', 'Autorización de procedimientos adicionales', 'Autorización de procedimientos adicionales', 'Autorizo las actuaciones adicionales que se describen a continuación, luego de que me fueron explicadas.'],
  ];
  app.post('/api/consent/semilla', verificarToken, admin, (req, res) => tx(async (conn) => {
    const eid = req.user.empresa_id; let n = 0;
    for (const [nombre, titulo, objeto, intro] of SEMILLA) {
      const [ex] = await conn.query('SELECT id FROM consent_plantillas WHERE empresa_id=? AND nombre=?', [eid, nombre]);
      if (ex.length) continue;
      const [r] = await conn.query('INSERT INTO consent_plantillas (empresa_id, nombre, activa, created_by) VALUES (?,?,0,?)', [eid, nombre, req.user.id]);
      await nuevaVersion(conn, req, r.insertId, { titulo, contenido: textoBase(objeto, intro), campos: CAMPOS_STD });
      n++;
    }
    await audit(conn, req, 'semilla', 'consent_plantilla', null, { creadas: n });
    return { creadas: n };
  }, res));

  // ── Documentos ──────────────────────────────────────────────
  const SEL_D = `SELECT d.id, d.numero, d.estado, d.procedimiento, d.paciente_id, d.historia_id, d.reemplaza_a, (d.pdf IS NOT NULL) AS tiene_pdf,
      DATE_FORMAT(d.created_at,'%Y-%m-%d %H:%i') AS creado, DATE_FORMAT(d.firmado_at,'%Y-%m-%d %H:%i') AS firmado,
      p.nombre AS plantilla_nombre, v.version, pa.nombre AS paciente_nombre, c.nombre AS cliente_nombre, u.nombre AS veterinario_nombre
    FROM consent_documentos d JOIN consent_plantillas p ON p.id=d.plantilla_id JOIN consent_plantilla_versiones v ON v.id=d.version_id
    JOIN pacientes pa ON pa.id=d.paciente_id JOIN clientes c ON c.id=d.cliente_id LEFT JOIN usuarios u ON u.id=d.veterinario_id`;

  app.get('/api/consent/documentos', verificarToken, todos, ah(async (req, res) => {
    const p = [req.user.empresa_id]; let f = '';
    if (req.query.estado) { f += ' AND d.estado=?'; p.push(req.query.estado); }
    const q = txt(req.query.q, 60);
    if (q) { f += ' AND (pa.nombre LIKE ? OR c.nombre LIKE ? OR d.numero=?)'; p.push(`%${q}%`, `%${q}%`, parseInt(q) || 0); }
    const [rows] = await pool.query(`${SEL_D} WHERE d.empresa_id=?${f} ORDER BY d.id DESC LIMIT 300`, p);
    res.json({ ok: true, documentos: rows });
  }));
  app.get('/api/consent/paciente/:id', verificarToken, todos, ah(async (req, res) => {
    const eid = req.user.empresa_id;
    const [[pa]] = await pool.query('SELECT pa.id, pa.nombre, pa.especie, c.nombre AS cliente_nombre FROM pacientes pa JOIN clientes c ON c.id=pa.cliente_id WHERE pa.id=? AND pa.empresa_id=?', [req.params.id, eid]);
    if (!pa) return res.status(404).json({ ok: false, error: 'Paciente no encontrado' });
    const [rows] = await pool.query(`${SEL_D} WHERE d.empresa_id=? AND d.paciente_id=? ORDER BY d.id DESC`, [eid, pa.id]);
    res.json({ ok: true, paciente: pa, documentos: rows });
  }));

  app.get('/api/consent/documentos/:id', verificarToken, todos, ah(async (req, res) => {
    const eid = req.user.empresa_id;
    const [[d]] = await pool.query(`${SEL_D} WHERE d.id=? AND d.empresa_id=?`, [req.params.id, eid]);
    if (!d) return res.status(404).json({ ok: false, error: 'Documento no encontrado' });
    if (!esClin(req)) return res.json({ ok: true, clinico: false, documento: d }); // recepción: solo estado/completitud
    const [[x]] = await pool.query(`SELECT ${DOC_COLS} FROM consent_documentos WHERE id=? AND empresa_id=?`, [d.id, eid]);
    const ver = (await pool.query('SELECT titulo, campos_json FROM consent_plantilla_versiones WHERE id=?', [x.version_id]))[0][0] || {};
    const campos = parse(ver.campos_json, []), valores = parse(x.campos_json, {});
    const [[cli]] = await pool.query('SELECT c.nombre, c.documento FROM clientes c WHERE c.id=?', [x.cliente_id]);
    const { firma_img, campos_json, ...resto } = x;
    res.json({ ok: true, clinico: true, documento: { ...d, ...resto, titulo: ver.titulo, campos, valores, tiene_firma: !!firma_img, cliente_documento: cli ? cli.documento : '', cliente_nombre: cli ? cli.nombre : d.cliente_nombre, faltantes: faltantes(campos, valores, x.procedimiento) } });
  }));

  app.post('/api/consent/documentos', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const b = req.body || {}, eid = req.user.empresa_id;
    const [[pl]] = await conn.query('SELECT id FROM consent_plantillas WHERE id=? AND empresa_id=? AND activa=1', [b.plantilla_id, eid]);
    if (!pl) throw new Error('La plantilla no existe o no está activa');
    const ver = await versionActual(conn, pl.id, eid);
    const campos = parse(ver.campos_json, []), valores = limpiarValores(campos, b.campos);
    const proc = txt(b.procedimiento, 200);
    const ctx = await contexto(conn, eid, b.paciente_id, req.user.id, proc);
    let historiaId = null;
    if (b.historia_id) {
      const [h] = await conn.query('SELECT id FROM historias WHERE id=? AND empresa_id=? AND paciente_id=?', [b.historia_id, eid, b.paciente_id]);
      if (!h.length) throw new Error('La consulta no corresponde a este paciente');
      historiaId = h[0].id;
    }
    const [[{ n }]] = await conn.query('SELECT COALESCE(MAX(numero),0)+1 AS n FROM consent_documentos WHERE empresa_id=? FOR UPDATE', [eid]);
    const [r] = await conn.query(
      `INSERT INTO consent_documentos (empresa_id, numero, paciente_id, cliente_id, historia_id, plantilla_id, version_id, procedimiento, estado, campos_json, contenido_final, veterinario_id, created_by, created_at, reemplaza_a)
       VALUES (?,?,?,?,?,?,?,?,'borrador',?,?,?,?,${AHORA},?)`,
      [eid, n, ctx.pa.id, ctx.pa.cliente_id, historiaId, pl.id, ver.id, proc, JSON.stringify(valores), render(ver.contenido, ctx.vars, campos, valores), req.user.id, req.user.id, null]);
    await audit(conn, req, 'crear', 'consent_documento', r.insertId, { numero: n, paciente_id: ctx.pa.id, plantilla_id: pl.id, version: ver.version });
    return { id: r.insertId, numero: n };
  }, res));

  async function docEditable(conn, id, eid) {
    const [[d]] = await conn.query(`SELECT ${DOC_COLS} FROM consent_documentos WHERE id=? AND empresa_id=? FOR UPDATE`, [id, eid]);
    if (!d) throw new Error('Documento no encontrado');
    return d;
  }
  async function rerender(conn, d, eid, valoresNuevos, procNuevo) {
    const ver = (await conn.query('SELECT * FROM consent_plantilla_versiones WHERE id=?', [d.version_id]))[0][0];
    const campos = parse(ver.campos_json, []);
    const valores = valoresNuevos ? limpiarValores(campos, valoresNuevos) : parse(d.campos_json, {});
    const proc = procNuevo !== undefined ? txt(procNuevo, 200) : d.procedimiento;
    const ctx = await contexto(conn, eid, d.paciente_id, d.veterinario_id, proc);
    return { campos, valores, proc, texto: render(ver.contenido, ctx.vars, campos, valores) };
  }

  app.put('/api/consent/documentos/:id', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const eid = req.user.empresa_id, d = await docEditable(conn, req.params.id, eid);
    if (d.estado !== 'borrador') throw new Error('Solo se edita un borrador. Para cambiar un documento presentado o firmado usa "Reemplazar".');
    const b = req.body || {};
    const x = await rerender(conn, d, eid, b.campos || {}, b.procedimiento);
    await conn.query('UPDATE consent_documentos SET procedimiento=?, campos_json=?, contenido_final=? WHERE id=?', [x.proc, JSON.stringify(x.valores), x.texto, d.id]);
    await audit(conn, req, 'editar_borrador', 'consent_documento', d.id, {});
    return {};
  }, res));

  app.put('/api/consent/documentos/:id/presentar', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const eid = req.user.empresa_id, d = await docEditable(conn, req.params.id, eid);
    if (d.estado !== 'borrador') throw new Error('Solo se presenta un borrador');
    const x = await rerender(conn, d, eid);
    const f = faltantes(x.campos, x.valores, x.proc);
    if (f.length) throw new Error('Faltan campos obligatorios: ' + f.join(', '));
    await conn.query(`UPDATE consent_documentos SET estado='pendiente', contenido_final=?, contenido_hash=?, presentado_por=?, presentado_at=${AHORA} WHERE id=?`, [x.texto, sha256(x.texto), req.user.id, d.id]);
    await audit(conn, req, 'presentar', 'consent_documento', d.id, {});
    return {};
  }, res));

  async function construirPdf(db, id, eid) {
    const [[d]] = await db.query(
      `SELECT d.*, DATE_FORMAT(COALESCE(d.firmado_at, d.anulado_at),'%d/%m/%Y %H:%i') AS fecha_evento, v.titulo, u.nombre AS vet, ur.nombre AS registrado_por_n
       FROM consent_documentos d JOIN consent_plantilla_versiones v ON v.id=d.version_id LEFT JOIN usuarios u ON u.id=d.veterinario_id LEFT JOIN usuarios ur ON ur.id=d.firmado_por
       WHERE d.id=? AND d.empresa_id=?`, [id, eid]);
    if (!d) throw new Error('Documento no encontrado');
    const [[em]] = await db.query('SELECT nombre_clinica, direccion, telefono, email FROM empresas WHERE id=?', [eid]);
    return pdfConsent({ clinica: em || {}, doc: d, titulo: d.titulo, texto: d.contenido_final, vet: d.vet });
  }

  const ipDe = (req) => String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim().slice(0, 60);

  app.post('/api/consent/documentos/:id/firmar', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const eid = req.user.empresa_id, b = req.body || {}, d = await docEditable(conn, req.params.id, eid);
    if (d.estado !== 'pendiente') throw new Error('El documento debe estar pendiente de aceptación');
    if (!b.acepta) throw new Error('El propietario debe aceptar expresamente el documento');
    const nombre = txt(b.nombre, 150), ident = txt(b.identificacion, 40);
    if (nombre.length < 3 || !ident) throw new Error('Nombre e identificación del firmante son obligatorios');
    let img = null;
    if (b.firma_img) {
      if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(b.firma_img) || b.firma_img.length > 700000) throw new Error('Firma inválida o demasiado grande');
      img = b.firma_img;
    }
    await conn.query(
      `UPDATE consent_documentos SET estado='firmado', firmante_nombre=?, firmante_identificacion=?, firmante_relacion=?, firma_tipo=?, firma_img=?,
         firmado_por=?, firmado_at=${AHORA}, firma_ip=?, firma_ua=? WHERE id=?`,
      [nombre, ident, txt(b.relacion, 60) || 'Propietario', img ? 'dibujada' : 'aceptacion', img, req.user.id, ipDe(req), txt(req.headers['user-agent'], 255), d.id]);
    const buf = await construirPdf(conn, d.id, eid);
    await conn.query('UPDATE consent_documentos SET pdf=?, pdf_hash=? WHERE id=?', [buf, sha256(buf), d.id]);
    if (d.reemplaza_a) {
      await conn.query(`UPDATE consent_documentos SET estado='reemplazado' WHERE id=? AND empresa_id=? AND estado IN ('firmado','pendiente','rechazado')`, [d.reemplaza_a, eid]);
      await audit(conn, req, 'reemplazado', 'consent_documento', d.reemplaza_a, { por: d.id });
    }
    await audit(conn, req, 'firmar', 'consent_documento', d.id, { firmante: nombre, tipo: img ? 'dibujada' : 'aceptacion' });
    return {};
  }, res));

  app.post('/api/consent/documentos/:id/rechazar', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const eid = req.user.empresa_id, b = req.body || {}, d = await docEditable(conn, req.params.id, eid);
    if (d.estado !== 'pendiente') throw new Error('El documento debe estar pendiente de aceptación');
    const obs = txt(b.observaciones, 255);
    await conn.query(
      `UPDATE consent_documentos SET estado='rechazado', rechazo_obs=?, firmante_nombre=?, firmante_identificacion=?, firmante_relacion=?, firmado_por=?, firmado_at=${AHORA}, firma_ip=?, firma_ua=? WHERE id=?`,
      [obs, txt(b.nombre, 150), txt(b.identificacion, 40), txt(b.relacion, 60), req.user.id, ipDe(req), txt(req.headers['user-agent'], 255), d.id]);
    const buf = await construirPdf(conn, d.id, eid);
    await conn.query('UPDATE consent_documentos SET pdf=?, pdf_hash=? WHERE id=?', [buf, sha256(buf), d.id]);
    await audit(conn, req, 'rechazar', 'consent_documento', d.id, { obs });
    return {};
  }, res));

  app.put('/api/consent/documentos/:id/anular', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const eid = req.user.empresa_id, d = await docEditable(conn, req.params.id, eid), m = txt((req.body || {}).motivo, 255);
    if (m.length < 3) throw new Error('El motivo de la anulación es obligatorio');
    if (['anulado', 'reemplazado'].includes(d.estado)) throw new Error('El documento ya está anulado o reemplazado');
    // el PDF firmado original se conserva intacto; solo cambia el estado y se registra quién y por qué
    await conn.query(`UPDATE consent_documentos SET estado='anulado', anulado_por=?, anulado_at=${AHORA}, motivo_anulacion=? WHERE id=?`, [req.user.id, m, d.id]);
    await audit(conn, req, 'anular', 'consent_documento', d.id, { motivo: m, estado_previo: d.estado });
    return {};
  }, res));

  app.post('/api/consent/documentos/:id/reemplazar', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const eid = req.user.empresa_id, d = await docEditable(conn, req.params.id, eid);
    if (['borrador', 'reemplazado'].includes(d.estado)) throw new Error('Este documento no se puede reemplazar');
    const x = await rerender(conn, d, eid);
    const [[{ n }]] = await conn.query('SELECT COALESCE(MAX(numero),0)+1 AS n FROM consent_documentos WHERE empresa_id=? FOR UPDATE', [eid]);
    const [r] = await conn.query(
      `INSERT INTO consent_documentos (empresa_id, numero, paciente_id, cliente_id, historia_id, plantilla_id, version_id, procedimiento, estado, campos_json, contenido_final, veterinario_id, created_by, created_at, reemplaza_a)
       VALUES (?,?,?,?,?,?,?,?,'borrador',?,?,?,?,${AHORA},?)`,
      [eid, n, d.paciente_id, d.cliente_id, d.historia_id, d.plantilla_id, d.version_id, x.proc, JSON.stringify(x.valores), x.texto, req.user.id, req.user.id, d.id]);
    await audit(conn, req, 'reemplazar', 'consent_documento', d.id, { nuevo: r.insertId });
    return { id: r.insertId, numero: n };
  }, res));

  app.get('/api/consent/documentos/:id/pdf', verificarToken, clinico, ah(async (req, res) => {
    const eid = req.user.empresa_id;
    const [[d]] = await pool.query('SELECT id, numero, pdf FROM consent_documentos WHERE id=? AND empresa_id=?', [req.params.id, eid]);
    if (!d) return res.status(404).json({ ok: false, error: 'Documento no encontrado' });
    const buf = d.pdf || await construirPdf(pool, d.id, eid); // borrador/pendiente: vista con marca "NO FIRMADO"
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="consentimiento-${d.numero}.pdf"`);
    res.send(buf);
  }));
};
