// ══════════════════════════════════════════════════════════════
// MEDICINA PREVENTIVA — vacunación y desparasitación
// No calcula dosis: el veterinario la ingresa. El sistema solo calcula fechas.
// ══════════════════════════════════════════════════════════════
module.exports = function ({ app, pool, verificarToken, requireRoles, audit, notificar, ah }) {
  const TZ_H = Math.trunc(Number(process.env.CLINIC_TZ_OFFSET_HOURS ?? 5)) || 0;
  const LOCAL = `DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${TZ_H} HOUR)`;
  const TIPOS = ['vacuna', 'desparasitacion'];
  const RESULTADOS = ['pendiente', 'mensaje_enviado', 'confirmado', 'cita_agendada', 'sin_respuesta'];
  const todos = requireRoles('propietario', 'veterinario', 'recepcion');
  const clinico = requireRoles('propietario', 'veterinario');
  const soloProp = requireRoles('propietario');

  // ── Utilidades ──────────────────────────────────────────────
  const esFecha = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(new Date(s + 'T00:00:00Z'));
  const sumarDias = (f, d) => { const x = new Date(f + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + d); return x.toISOString().slice(0, 10); };
  const normFH = (s) => {
    const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?$/.exec(String(s || ''));
    return m && esFecha(m[1]) ? `${m[1]} ${m[2]}:${m[3] || '00'}` : null;
  };
  const txt = (v, n) => String(v ?? '').trim().slice(0, n);
  const hoyLocal = async (db = pool) => (await db.query(`SELECT DATE_FORMAT(${LOCAL},'%Y-%m-%d') AS h`))[0][0].h;
  const ahoraLocal = async (db = pool, min = 0) =>
    (await db.query(`SELECT DATE_FORMAT(DATE_ADD(${LOCAL}, INTERVAL ? MINUTE),'%Y-%m-%d %H:%i:%s') AS a`, [min]))[0][0].a;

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

  async function diasAlerta(db, eid) {
    const [r] = await db.query('SELECT dias_alerta FROM prev_config WHERE empresa_id=?', [eid]);
    const l = String(r[0]?.dias_alerta || '7,3,1').split(',').map(Number).filter(n => n > 0);
    return l.length ? l : [7, 3, 1];
  }

  // "Vencida / hoy / próxima" se CALCULA; nunca se guarda ni se confunde con "aplicada"
  function estadoCalc(pg, hoy, maxAlerta) {
    if (pg.estado === 'aplicada' || pg.estado === 'cancelada') return pg.estado;
    if (pg.fecha_confirmada < hoy) return 'vencida';
    if (pg.fecha_confirmada === hoy) return 'pendiente_hoy';
    return pg.fecha_confirmada <= sumarDias(hoy, maxAlerta) ? 'proxima' : 'futura';
  }

  async function pacienteDe(db, id, eid) {
    const [r] = await db.query(
      `SELECT pa.id, pa.nombre, pa.especie, pa.raza, pa.sexo, pa.peso, pa.cliente_id,
              DATE_FORMAT(pa.fecha_nacimiento,'%Y-%m-%d') AS fecha_nacimiento,
              c.nombre AS cliente_nombre, c.telefono AS cliente_telefono
       FROM pacientes pa JOIN clientes c ON c.id=pa.cliente_id WHERE pa.id=? AND pa.empresa_id=?`, [id, eid]);
    return r[0] || null;
  }

  const SEL_PG = `SELECT pg.id, pg.paciente_id, pg.tipo, pg.descripcion, pg.etapa, pg.protocolo_id, pg.intervalo_dias,
      (SELECT ap.lote FROM prev_aplicaciones ap WHERE ap.id=pg.origen_aplicacion_id) AS lote,
      DATE_FORMAT(pg.fecha_sugerida,'%Y-%m-%d') AS fecha_sugerida,
      DATE_FORMAT(pg.fecha_confirmada,'%Y-%m-%d') AS fecha_confirmada,
      pg.estado, pg.aplicacion_id, pg.motivo_cancelacion, uc.nombre AS confirmado_por_nombre,
      (SELECT resultado FROM prev_contactos k WHERE k.programacion_id=pg.id ORDER BY k.id DESC LIMIT 1) AS ultimo_contacto,
      (SELECT COUNT(*) FROM prev_programacion_historial h WHERE h.programacion_id=pg.id) AS reprogramaciones
    FROM prev_programaciones pg LEFT JOIN usuarios uc ON uc.id=pg.confirmado_por`;

  // Crea una programación (usada al registrar una aplicación o de forma independiente)
  async function crearProgramacion(conn, req, p) {
    const eid = req.user.empresa_id;
    if (!TIPOS.includes(p.tipo)) throw new Error('Tipo inválido');
    let intervalo = p.intervalo_dias ? parseInt(p.intervalo_dias) : null;
    if (p.protocolo_id) {
      const [pr] = await conn.query('SELECT intervalo_dias FROM prev_protocolos WHERE id=? AND empresa_id=? AND tipo=? AND activo=1',
        [p.protocolo_id, eid, p.tipo]);
      if (!pr.length) throw new Error('Protocolo no válido');
      intervalo = pr[0].intervalo_dias;
    }
    if (intervalo !== null && !(intervalo > 0 && intervalo <= 3650)) throw new Error('Intervalo inválido');
    const hoy = await hoyLocal(conn);
    const base = esFecha(p.base_fecha) ? p.base_fecha : hoy;
    const sugerida = intervalo ? sumarDias(base, intervalo) : null;
    const confirmada = esFecha(p.fecha_confirmada) ? p.fecha_confirmada : sugerida;
    if (!confirmada) throw new Error('Indica la fecha de la próxima dosis o selecciona un intervalo');
    if (confirmada < hoy) throw new Error('La fecha de la próxima dosis no puede estar en el pasado');
    const descripcion = txt(p.descripcion, 200);
    if (!descripcion) throw new Error('Indica qué se aplicará en la próxima dosis');
    const [r] = await conn.query(
      `INSERT INTO prev_programaciones (empresa_id, paciente_id, tipo, descripcion, etapa, protocolo_id, intervalo_dias,
         origen_aplicacion_id, fecha_sugerida, fecha_confirmada, confirmado_por, confirmado_at, estado)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'programada')`,
      [eid, p.paciente_id, p.tipo, descripcion, txt(p.etapa, 80), p.protocolo_id || null, intervalo,
       p.origen_aplicacion_id || null, sugerida, confirmada, req.user.id, await ahoraLocal(conn)]);
    await audit(conn, req, 'programar', 'prev_programacion', r.insertId, { sugerida, confirmada, intervalo });
    return r.insertId;
  }

  // ── Configuración ───────────────────────────────────────────
  app.get('/api/prev/config', verificarToken, todos, ah(async (req, res) => {
    res.json({ ok: true, dias_alerta: await diasAlerta(pool, req.user.empresa_id) });
  }));
  app.put('/api/prev/config', verificarToken, soloProp, ah(async (req, res) => {
    const l = [...new Set(String((req.body || {}).dias_alerta || '').split(',').map(s => parseInt(s)).filter(n => n > 0 && n <= 60))]
      .sort((a, b) => b - a).slice(0, 5);
    if (!l.length) return res.status(400).json({ ok: false, error: 'Indica al menos un día de anticipación (ej. 7,3,1)' });
    await pool.query(
      `INSERT INTO prev_config (empresa_id, dias_alerta) VALUES (?,?) ON DUPLICATE KEY UPDATE dias_alerta=VALUES(dias_alerta)`,
      [req.user.empresa_id, l.join(',')]);
    await audit(pool, req, 'configurar', 'prev_config', null, { dias_alerta: l });
    res.json({ ok: true, dias_alerta: l });
  }));

  // ── Protocolos / intervalos (los define cada clínica) ───────
  app.get('/api/prev/protocolos', verificarToken, todos, ah(async (req, res) => {
    const soloAct = req.query.activo === '1' ? ' AND activo=1' : '';
    const [rows] = await pool.query(
      `SELECT * FROM prev_protocolos WHERE empresa_id=?${soloAct} ORDER BY tipo, nombre`, [req.user.empresa_id]);
    res.json({ ok: true, protocolos: rows });
  }));
  app.post('/api/prev/protocolos', verificarToken, soloProp, ah(async (req, res) => {
    const b = req.body || {}, intervalo = parseInt(b.intervalo_dias);
    if (!TIPOS.includes(b.tipo) || !txt(b.nombre, 120) || !(intervalo > 0 && intervalo <= 3650))
      return res.status(400).json({ ok: false, error: 'Tipo, nombre e intervalo (días) son obligatorios' });
    const [r] = await pool.query(
      `INSERT INTO prev_protocolos (empresa_id, tipo, nombre, especie, intervalo_dias, notas) VALUES (?,?,?,?,?,?)`,
      [req.user.empresa_id, b.tipo, txt(b.nombre, 120), txt(b.especie, 50) || null, intervalo, txt(b.notas, 255)]);
    await audit(pool, req, 'crear', 'prev_protocolo', r.insertId, { nombre: b.nombre, intervalo });
    res.json({ ok: true, id: r.insertId });
  }));
  app.put('/api/prev/protocolos/:id', verificarToken, soloProp, ah(async (req, res) => {
    const b = req.body || {};
    const [r] = await pool.query(
      `UPDATE prev_protocolos SET nombre=COALESCE(?,nombre), especie=COALESCE(?,especie),
         intervalo_dias=COALESCE(?,intervalo_dias), notas=COALESCE(?,notas), activo=COALESCE(?,activo)
       WHERE id=? AND empresa_id=?`,
      [b.nombre ? txt(b.nombre, 120) : null, b.especie !== undefined ? txt(b.especie, 50) : null,
       parseInt(b.intervalo_dias) > 0 ? parseInt(b.intervalo_dias) : null, b.notas !== undefined ? txt(b.notas, 255) : null,
       b.activo === undefined ? null : (b.activo ? 1 : 0), req.params.id, req.user.empresa_id]);
    if (!r.affectedRows) return res.status(404).json({ ok: false, error: 'Protocolo no encontrado' });
    await audit(pool, req, 'editar', 'prev_protocolo', req.params.id, b);
    res.json({ ok: true });
  }));

  // ── Ficha preventiva de un paciente ─────────────────────────
  app.get('/api/prev/paciente/:id', verificarToken, todos, ah(async (req, res) => {
    const eid = req.user.empresa_id;
    const pac = await pacienteDe(pool, req.params.id, eid);
    if (!pac) return res.status(404).json({ ok: false, error: 'Paciente no encontrado' });
    const hoy = await hoyLocal(), dias = await diasAlerta(pool, eid), maxA = Math.max(...dias);

    
    const [aplicaciones] = await pool.query(
      `SELECT a.id, a.tipo, a.historia_id, a.producto_id, a.producto_nombre, a.cobertura, a.principio_activo, a.fabricante,
              a.presentacion, a.concentracion, a.dosis, a.unidad, a.via, a.sitio, a.cantidad_usada, a.lote,
              DATE_FORMAT(a.caducidad,'%Y-%m-%d') AS caducidad, DATE_FORMAT(a.aplicada_at,'%Y-%m-%d %H:%i') AS aplicada_at,
              a.peso_kg, a.observaciones, a.reaccion, a.estado, a.motivo_anulacion, a.veterinario_id, v.nombre AS veterinario_nombre
       FROM prev_aplicaciones a LEFT JOIN usuarios v ON v.id=a.veterinario_id
       WHERE a.empresa_id=? AND a.paciente_id=? ORDER BY a.aplicada_at DESC, a.id DESC`, [eid, pac.id]);
    const [pgs] = await pool.query(
      `${SEL_PG} WHERE pg.empresa_id=? AND pg.paciente_id=? ORDER BY pg.fecha_confirmada DESC, pg.id DESC`, [eid, pac.id]);
    const [hist] = await pool.query(
      `SELECT h.programacion_id, DATE_FORMAT(h.fecha_anterior,'%Y-%m-%d') AS fecha_anterior,
              DATE_FORMAT(h.fecha_nueva,'%Y-%m-%d') AS fecha_nueva, h.motivo, u.nombre AS usuario,
              DATE_FORMAT(h.created_at,'%Y-%m-%d %H:%i') AS cuando
       FROM prev_programacion_historial h JOIN prev_programaciones pg ON pg.id=h.programacion_id
       LEFT JOIN usuarios u ON u.id=h.usuario_id
       WHERE h.empresa_id=? AND pg.paciente_id=? ORDER BY h.id DESC`, [eid, pac.id]);

    // Recepción: solo ve qué, cuándo y estado; nunca dosis, vía, lote ni observaciones clínicas
    const lista = req.user.rol === 'recepcion'
      ? aplicaciones.map(a => ({ id: a.id, tipo: a.tipo, producto_nombre: a.producto_nombre, aplicada_at: a.aplicada_at, estado: a.estado }))
      : aplicaciones;
    res.json({
      ok: true, hoy, dias_alerta: dias, paciente: pac, aplicaciones: lista, reprogramaciones: hist,
      programaciones: pgs.map(p => ({ ...p, lote: req.user.rol === 'recepcion' ? undefined : p.lote, estado_calc: estadoCalc(p, hoy, maxA) })),
    });
  }));

  // ── Registrar una aplicación real ───────────────────────────
  app.post('/api/prev/aplicaciones', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const b = req.body || {}, eid = req.user.empresa_id;
    if (!TIPOS.includes(b.tipo)) throw new Error('Tipo inválido');
    const pac = await pacienteDe(conn, b.paciente_id, eid);
    if (!pac) throw new Error('Paciente no válido');

    let historiaId = null;
    if (b.historia_id) {
      const [h] = await conn.query('SELECT id FROM historias WHERE id=? AND empresa_id=? AND paciente_id=?', [b.historia_id, eid, pac.id]);
      if (!h.length) throw new Error('La consulta no corresponde a este paciente');
      historiaId = h[0].id;
    }
    let productoId = null, nombre = txt(b.producto_nombre, 150);
    if (b.producto_id) {
      const [p] = await conn.query('SELECT id, nombre FROM productos WHERE id=? AND empresa_id=?', [b.producto_id, eid]);
      if (!p.length) throw new Error('Producto no válido');
      productoId = p[0].id; nombre = nombre || p[0].nombre;
    }
    if (!nombre) throw new Error('Indica el producto aplicado');
    if (!txt(b.dosis, 40)) throw new Error('La dosis es obligatoria (la ingresa y valida el veterinario)');

    const fh = normFH(b.aplicada_at);
    if (!fh) throw new Error('Fecha y hora de aplicación inválidas');
    if (fh > await ahoraLocal(conn, 10)) throw new Error('La fecha de aplicación no puede ser futura');
    const cad = b.caducidad ? (esFecha(b.caducidad) ? b.caducidad : null) : null;
    if (b.caducidad && !cad) throw new Error('Fecha de caducidad inválida');

    let vetId = req.user.id;
    if (req.user.rol === 'propietario' && b.veterinario_id) {
      const [v] = await conn.query(`SELECT id FROM usuarios WHERE id=? AND empresa_id=? AND rol='veterinario' AND activo=1`, [b.veterinario_id, eid]);
      if (!v.length) throw new Error('Veterinario no válido');
      vetId = v[0].id;
    }
    const peso = Number(b.peso_kg) > 0 ? Number(b.peso_kg) : (pac.peso || null);

    const [ins] = await conn.query(
      `INSERT INTO prev_aplicaciones (empresa_id, paciente_id, historia_id, tipo, producto_id, producto_nombre, cobertura,
         principio_activo, fabricante, presentacion, concentracion, dosis, unidad, via, sitio, cantidad_usada, lote, caducidad,
         aplicada_at, peso_kg, veterinario_id, observaciones, reaccion, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [eid, pac.id, historiaId, b.tipo, productoId, nombre, txt(b.cobertura, 200), txt(b.principio_activo, 150),
       txt(b.fabricante, 120), txt(b.presentacion, 60), txt(b.concentracion, 60), txt(b.dosis, 40), txt(b.unidad, 20),
       txt(b.via, 40), txt(b.sitio, 60), Number(b.cantidad_usada) > 0 ? Number(b.cantidad_usada) : null, txt(b.lote, 60), cad,
       fh, peso, vetId, txt(b.observaciones, 2000), txt(b.reaccion, 2000), req.user.id]);
    const apId = ins.insertId;

    // Solo una aplicación real completa una programación
    if (b.programacion_id) {
      const [pg] = await conn.query(
        `SELECT id FROM prev_programaciones WHERE id=? AND empresa_id=? AND paciente_id=? AND tipo=?
         AND estado IN ('programada','reprogramada') FOR UPDATE`, [b.programacion_id, eid, pac.id, b.tipo]);
      if (!pg.length) throw new Error('La programación seleccionada ya no está pendiente');
      await conn.query(`UPDATE prev_programaciones SET estado='aplicada', aplicacion_id=? WHERE id=?`, [apId, pg[0].id]);
    }

    let proxId = null;
    const px = b.proxima || {};
    if (px.activar) {
      proxId = await crearProgramacion(conn, req, {
        paciente_id: pac.id, tipo: b.tipo, descripcion: px.descripcion || nombre, etapa: px.etapa,
        protocolo_id: px.protocolo_id, intervalo_dias: px.intervalo_dias, fecha_confirmada: px.fecha_confirmada,
        base_fecha: fh.slice(0, 10), origen_aplicacion_id: apId });
    }
    await audit(conn, req, 'crear', 'prev_aplicacion', apId, { tipo: b.tipo, producto: nombre, paciente_id: pac.id, historia_id: historiaId });
    return { id: apId, programacion_id: proxId };
  }, res));

  // Corrección de una aplicación (queda auditado el antes y el después)
  app.put('/api/prev/aplicaciones/:id', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const b = req.body || {}, eid = req.user.empresa_id;
    if (txt(b.motivo_correccion, 255).length < 3) throw new Error('El motivo de la corrección es obligatorio');
    const [[a]] = await conn.query('SELECT * FROM prev_aplicaciones WHERE id=? AND empresa_id=? FOR UPDATE', [req.params.id, eid]);
    if (!a) throw new Error('Aplicación no encontrada');
    if (a.estado !== 'aplicada') throw new Error('No se puede corregir una aplicación anulada');
    if (req.user.rol === 'veterinario' && a.veterinario_id !== req.user.id) throw new Error('Solo puedes corregir tus propias aplicaciones');
    const campos = { dosis: 40, unidad: 20, via: 40, sitio: 60, lote: 60, observaciones: 2000, reaccion: 2000 };
    const antes = {}, despues = {}, sets = [], vals = [];
    for (const [k, n] of Object.entries(campos)) {
      if (b[k] === undefined) continue;
      const nv = txt(b[k], n);
      if (k === 'dosis' && !nv) throw new Error('La dosis no puede quedar vacía');
      if (nv !== (a[k] ?? '')) { antes[k] = a[k]; despues[k] = nv; sets.push(`${k}=?`); vals.push(nv); }
    }
    if (b.caducidad !== undefined) {
      const nc = b.caducidad || null;
      if (nc && !esFecha(nc)) throw new Error('Fecha de caducidad inválida');
      sets.push('caducidad=?'); vals.push(nc); despues.caducidad = nc;
    }
    if (!sets.length) throw new Error('No hay cambios que guardar');
    await conn.query(`UPDATE prev_aplicaciones SET ${sets.join(',')} WHERE id=?`, [...vals, a.id]);
    await audit(conn, req, 'corregir', 'prev_aplicacion', a.id, { motivo: txt(b.motivo_correccion, 255), antes, despues });
    return {};
  }, res));

  app.put('/api/prev/aplicaciones/:id/anular', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const eid = req.user.empresa_id, motivo = txt((req.body || {}).motivo, 255);
    if (motivo.length < 3) throw new Error('El motivo de la anulación es obligatorio');
    const [[a]] = await conn.query('SELECT * FROM prev_aplicaciones WHERE id=? AND empresa_id=? FOR UPDATE', [req.params.id, eid]);
    if (!a) throw new Error('Aplicación no encontrada');
    if (a.estado === 'anulada') throw new Error('La aplicación ya está anulada');
    if (req.user.rol === 'veterinario' && a.veterinario_id !== req.user.id) throw new Error('Solo puedes anular tus propias aplicaciones');
    await conn.query(`UPDATE prev_aplicaciones SET estado='anulada', anulada_por=?, anulada_at=?, motivo_anulacion=? WHERE id=?`,
      [req.user.id, await ahoraLocal(conn), motivo, a.id]);
    // la programación que esta aplicación había cumplido vuelve a quedar pendiente
    await conn.query(`UPDATE prev_programaciones SET estado='programada', aplicacion_id=NULL WHERE aplicacion_id=? AND empresa_id=?`, [a.id, eid]);
    await audit(conn, req, 'anular', 'prev_aplicacion', a.id, { motivo });
    return {};
  }, res));

  // ── Programaciones ──────────────────────────────────────────
  app.post('/api/prev/programaciones', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const b = req.body || {};
    if (!(await pacienteDe(conn, b.paciente_id, req.user.empresa_id))) throw new Error('Paciente no válido');
    return { id: await crearProgramacion(conn, req, b) };
  }, res));

  app.put('/api/prev/programaciones/:id/reprogramar', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const b = req.body || {}, eid = req.user.empresa_id, motivo = txt(b.motivo, 255);
    if (!esFecha(b.fecha_nueva)) throw new Error('Fecha nueva inválida');
    if (motivo.length < 3) throw new Error('El motivo de la reprogramación es obligatorio');
    const [[pg]] = await conn.query(
      `SELECT id, DATE_FORMAT(fecha_confirmada,'%Y-%m-%d') AS f FROM prev_programaciones
       WHERE id=? AND empresa_id=? AND estado IN ('programada','reprogramada') FOR UPDATE`, [req.params.id, eid]);
    if (!pg) throw new Error('Programación no encontrada o ya cerrada');
    if (pg.f === b.fecha_nueva) throw new Error('La fecha nueva es igual a la actual');
    if (b.fecha_nueva < await hoyLocal(conn)) throw new Error('La fecha nueva no puede estar en el pasado');
    await conn.query(
      `INSERT INTO prev_programacion_historial (empresa_id, programacion_id, fecha_anterior, fecha_nueva, motivo, usuario_id) VALUES (?,?,?,?,?,?)`,
      [eid, pg.id, pg.f, b.fecha_nueva, motivo, req.user.id]);
    await conn.query(`UPDATE prev_programaciones SET fecha_confirmada=?, estado='reprogramada', confirmado_por=?, confirmado_at=? WHERE id=?`,
      [b.fecha_nueva, req.user.id, await ahoraLocal(conn), pg.id]);
    await audit(conn, req, 'reprogramar', 'prev_programacion', pg.id, { de: pg.f, a: b.fecha_nueva, motivo });
    return {};
  }, res));

  app.put('/api/prev/programaciones/:id/cancelar', verificarToken, clinico, (req, res) => tx(async (conn) => {
    const motivo = txt((req.body || {}).motivo, 255);
    if (motivo.length < 3) throw new Error('El motivo de la cancelación es obligatorio');
    const [r] = await conn.query(
      `UPDATE prev_programaciones SET estado='cancelada', motivo_cancelacion=?
       WHERE id=? AND empresa_id=? AND estado IN ('programada','reprogramada')`, [motivo, req.params.id, req.user.empresa_id]);
    if (!r.affectedRows) throw new Error('Programación no encontrada o ya cerrada');
    await audit(conn, req, 'cancelar', 'prev_programacion', req.params.id, { motivo });
    return {};
  }, res));

  // Contacto con el propietario. NUNCA cambia el estado de la dosis.
  app.post('/api/prev/programaciones/:id/contacto', verificarToken, todos, ah(async (req, res) => {
    const b = req.body || {}, eid = req.user.empresa_id;
    if (!RESULTADOS.includes(b.resultado)) return res.status(400).json({ ok: false, error: 'Resultado inválido' });
    const [pg] = await pool.query('SELECT id, paciente_id FROM prev_programaciones WHERE id=? AND empresa_id=?', [req.params.id, eid]);
    if (!pg.length) return res.status(404).json({ ok: false, error: 'Programación no encontrada' });
    let citaId = null;
    if (b.cita_id) {
      const [c] = await pool.query('SELECT id FROM citas WHERE id=? AND empresa_id=? AND paciente_id=?', [b.cita_id, eid, pg[0].paciente_id]);
      if (!c.length) return res.status(400).json({ ok: false, error: 'La cita no corresponde a este paciente' });
      citaId = c[0].id;
    }
    await pool.query(
      `INSERT INTO prev_contactos (empresa_id, programacion_id, resultado, cita_id, nota, usuario_id) VALUES (?,?,?,?,?,?)`,
      [eid, pg[0].id, b.resultado, citaId, txt(b.nota, 255), req.user.id]);
    await audit(pool, req, 'contacto', 'prev_programacion', pg[0].id, { resultado: b.resultado });
    res.json({ ok: true });
  }));

  // ── Lista filtrable de pendientes (recepción / veterinario / propietario) ──
  app.get('/api/prev/pendientes', verificarToken, todos, ah(async (req, res) => {
    const eid = req.user.empresa_id, hoy = await hoyLocal(), maxA = Math.max(...await diasAlerta(pool, eid));
    const p = [eid]; let f = '';
    if (TIPOS.includes(req.query.tipo)) { f += ' AND pg.tipo=?'; p.push(req.query.tipo); }
    const q = txt(req.query.q, 60);
    if (q) { f += ' AND (pa.nombre LIKE ? OR c.nombre LIKE ? OR c.telefono LIKE ?)'; p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
    const [rows] = await pool.query(
      `${SEL_PG.replace('FROM prev_programaciones pg LEFT JOIN usuarios uc ON uc.id=pg.confirmado_por', '')},
         pa.nombre AS paciente_nombre, pa.especie, c.nombre AS cliente_nombre, c.telefono AS cliente_telefono
       FROM prev_programaciones pg
       LEFT JOIN usuarios uc ON uc.id=pg.confirmado_por
       JOIN pacientes pa ON pa.id=pg.paciente_id JOIN clientes c ON c.id=pa.cliente_id
       WHERE pg.empresa_id=? AND pg.estado IN ('programada','reprogramada')${f}
       ORDER BY pg.fecha_confirmada ASC LIMIT 800`, p);
    const want = req.query.estado || 'activas';
    const set = want === 'activas' ? ['vencida', 'pendiente_hoy', 'proxima'] : want === 'todas' ? null : want.split(',');
    const out = rows.map(r => ({ ...r, lote: req.user.rol === 'recepcion' ? undefined : r.lote, estado_calc: estadoCalc(r, hoy, maxA) })).filter(r => !set || set.includes(r.estado_calc));
    res.json({ ok: true, hoy, pendientes: out.slice(0, 500) });
  }));

  // ── Inventario de vacunas ───────────────────────────────────
  const datosVacuna = (b) => [
    TIPOS.includes(b.tipo) ? b.tipo : 'vacuna', txt(b.nombre, 150), txt(b.fabricante, 120), txt(b.lote, 60),
    esFecha(b.caducidad) ? b.caducidad : null, Math.max(parseInt(b.cantidad) || 0, 0),
  ];

  app.get('/api/prev/vacunas', verificarToken, clinico, ah(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT id, tipo, nombre, fabricante, lote, cantidad, DATE_FORMAT(caducidad,'%Y-%m-%d') AS caducidad
       FROM prev_vacunas WHERE empresa_id=? ORDER BY nombre, caducidad`, [req.user.empresa_id]);
    res.json({ ok: true, vacunas: rows });
  }));

  app.post('/api/prev/vacunas', verificarToken, soloProp, ah(async (req, res) => {
    const d = datosVacuna(req.body || {});
    if (!d[1] || !d[3]) return res.status(400).json({ ok: false, error: 'Nombre y lote son obligatorios' });
    const [r] = await pool.query(
      `INSERT INTO prev_vacunas (empresa_id, tipo, nombre, fabricante, lote, caducidad, cantidad) VALUES (?,?,?,?,?,?,?)`,
      [req.user.empresa_id, ...d]);
    await audit(pool, req, 'crear', 'prev_vacuna', r.insertId, { nombre: d[1], lote: d[3] });
    res.json({ ok: true, id: r.insertId });
  }));

  // ── Avisos internos (campana de notificaciones) ─────────────
  async function generarAvisos() {
    try {
      const hoy = await hoyLocal();
      const [emps] = await pool.query(`SELECT DISTINCT empresa_id FROM prev_programaciones WHERE estado IN ('programada','reprogramada')`);
      for (const { empresa_id: eid } of emps) {
        const objetivos = [-1, 0, ...await diasAlerta(pool, eid)];
        for (const d of objetivos) {
          const [rows] = await pool.query(
            `SELECT pg.id, pg.descripcion, pa.nombre AS paciente FROM prev_programaciones pg
             JOIN pacientes pa ON pa.id=pg.paciente_id
             WHERE pg.empresa_id=? AND pg.estado IN ('programada','reprogramada') AND pg.fecha_confirmada=?`,
            [eid, sumarDias(hoy, d)]);
          const titulo = d < 0 ? 'Dosis vencida' : d === 0 ? 'Dosis programada para hoy' : `Dosis en ${d} día${d === 1 ? '' : 's'}`;
          for (const r of rows) {
            const [ya] = await pool.query(
              `SELECT id FROM notificaciones WHERE empresa_id=? AND tipo='prev_recordatorio' AND ref_tipo='prev_programacion' AND ref_id=? AND titulo=? LIMIT 1`,
              [eid, r.id, titulo]);
            if (ya.length) continue;
            const detalle = `${r.paciente}: ${r.descripcion}`;
            await notificar(pool, eid, { rol: 'recepcion', tipo: 'prev_recordatorio', titulo, detalle, ref_tipo: 'prev_programacion', ref_id: r.id });
            await notificar(pool, eid, { rol: 'veterinario', tipo: 'prev_recordatorio', titulo, detalle, ref_tipo: 'prev_programacion', ref_id: r.id });
          }
        }
      }
    } catch (e) { console.error('prev avisos:', e.message); }
  }
  setTimeout(generarAvisos, 30 * 1000);
  setInterval(generarAvisos, 6 * 60 * 60 * 1000).unref();
};