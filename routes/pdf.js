// ══════════════════════════════════════════════════════════════
// PDF en servidor (pdfkit) — informes de laboratorio y consentimientos
// ══════════════════════════════════════════════════════════════
const PDFDocument = require('pdfkit');
const crypto = require('crypto');

const VERDE = '#0f6b4f', GRIS = '#5b6b7b';
// Helvetica (WinAnsi) no dibuja emojis ni símbolos raros: se limpian para que no salga basura
const L = (s) => String(s ?? '').replace(/[^\n\u0020-\u007E\u00A0-\u00FF\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026\u20AC]/g, '');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

function pdfBuffer(build, { marca = '', pie = '' } = {}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 42, bufferPages: true, info: { Producer: 'VetWof' } });
    const ch = [];
    doc.on('data', (c) => ch.push(c));
    doc.on('end', () => resolve(Buffer.concat(ch)));
    doc.on('error', reject);
    try {
      build(doc);
      const r = doc.bufferedPageRange();
      for (let i = 0; i < r.count; i++) {
        doc.switchToPage(i);
        if (marca) {
          doc.save();
          doc.rotate(-35, { origin: [297, 420] });
          doc.fillColor('#c0392b').fillOpacity(0.13).font('Helvetica-Bold').fontSize(80)
            .text(marca, 40, 380, { width: 520, align: 'center', lineBreak: false });
          doc.restore();
        }
        doc.fillOpacity(1);
        const mb = doc.page.margins.bottom; doc.page.margins.bottom = 0;
        doc.font('Helvetica').fontSize(8).fillColor(GRIS)
          .text(L(`${pie}  -  Página ${i + 1} de ${r.count}`), 42, doc.page.height - 30, { width: doc.page.width - 84, align: 'center', lineBreak: false });
        doc.page.margins.bottom = mb;
      }
      doc.end();
    } catch (e) { reject(e); }
  });
}

function cabecera(doc, clinica, titulo, derecha) {
  doc.rect(0, 0, doc.page.width, 78).fill(VERDE);
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(17).text(L(titulo), 42, 18, { width: 340, lineBreak: false });
  doc.font('Helvetica-Bold').fontSize(10).text(L(clinica.nombre_clinica || ''), 42, 42, { width: 340, lineBreak: false });
  const contacto = [clinica.direccion, clinica.telefono && 'Tel. ' + clinica.telefono, clinica.email].filter(Boolean).join('  -  ');
  doc.font('Helvetica').fontSize(8).text(L(contacto), 42, 57, { width: 400, lineBreak: false });
  if (derecha) doc.font('Helvetica-Bold').fontSize(12).text(L(derecha), 380, 22, { width: 173, align: 'right', lineBreak: false });
  doc.fillColor('#111'); doc.x = 42; doc.y = 96;
}
const asegurar = (doc, h) => { if (doc.y + h > doc.page.height - 60) { doc.addPage(); doc.x = 42; doc.y = 50; } };

function seccion(doc, t) {
  asegurar(doc, 40);
  doc.y += 6;
  doc.font('Helvetica-Bold').fontSize(10).fillColor(VERDE).text(L(t).toUpperCase(), 42, doc.y, { width: 511 });
  doc.moveTo(42, doc.y + 1).lineTo(553, doc.y + 1).strokeColor(VERDE).lineWidth(0.8).stroke();
  doc.y += 7; doc.fillColor('#111'); doc.x = 42;
}
function datos(doc, items) {
  let y = doc.y;
  for (let i = 0; i < items.length; i += 2) {
    if (y + 30 > doc.page.height - 60) { doc.addPage(); y = 50; }
    [items[i], items[i + 1]].forEach((it, k) => {
      if (!it) return;
      const x = 42 + k * 258;
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor(GRIS).text(L(it[0]).toUpperCase(), x, y, { width: 250, lineBreak: false });
      doc.font('Helvetica').fontSize(10).fillColor('#111').text(L(it[1] || '-'), x, y + 10, { width: 250, height: 13, ellipsis: true });
    });
    y += 30;
  }
  doc.x = 42; doc.y = y;
}
function parrafo(doc, label, texto) {
  if (!String(texto || '').trim()) return;
  asegurar(doc, 40);
  if (label) doc.font('Helvetica-Bold').fontSize(8.5).fillColor(GRIS).text(L(label).toUpperCase(), 42, doc.y, { width: 511 });
  doc.font('Helvetica').fontSize(10).fillColor('#111').text(L(texto), 42, doc.y, { width: 511 });
  doc.y += 4;
}

// ───────────────────────── LABORATORIO ─────────────────────────
const COLS = [{ x: 42, w: 215, t: 'Parámetro' }, { x: 260, w: 80, t: 'Resultado' }, { x: 345, w: 65, t: 'Unidad' }, { x: 415, w: 95, t: 'Referencia' }, { x: 512, w: 41, t: '' }];
function tablaHead(doc) {
  const y = doc.y;
  doc.rect(42, y, 511, 16).fill(VERDE);
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(8.5);
  COLS.forEach((c) => doc.text(L(c.t), c.x + 3, y + 4, { width: c.w - 4, lineBreak: false }));
  doc.y = y + 18; doc.fillColor('#111');
}
const refTxt = (a, b) => (a != null && b != null) ? `${+a} - ${+b}` : a != null ? `> ${+a}` : b != null ? `< ${+b}` : '-';
const PARAM_EST = { no_realizado: 'No realizado', no_disponible: 'No disponible', muestra_insuficiente: 'Muestra insuficiente' };

function pdfLab(d) {
  const { clinica, orden: o, resultado: r, valores } = d;
  const borrador = r.estado === 'borrador';
  return pdfBuffer((doc) => {
    cabecera(doc, clinica, 'Informe de laboratorio', 'Orden N° ' + String(o.numero).padStart(5, '0'));
    seccion(doc, 'Paciente');
    datos(doc, [
      ['Paciente', o.paciente_nombre], ['Propietario', o.cliente_nombre],
      ['Especie / raza', [o.especie, o.raza].filter(Boolean).join(' - ')], ['Sexo', o.sexo],
      ['Edad', o.edad], ['Peso', o.peso ? o.peso + ' kg' : ''],
      ['Médico solicitante', o.veterinario_nombre], ['Fecha de la orden', o.creada],
    ]);
    seccion(doc, 'Muestra');
    datos(doc, [
      ['Tipo de muestra', o.muestra_tipo], ['Fecha/hora de toma', (o.muestra_txt || '').replace('T', ' ')],
      ['Sitio', o.muestra_sitio], ['Recolectada por', o.muestra_recolector],
      ['Recipiente / anticoagulante', o.muestra_recipiente], ['Calidad / observaciones', o.muestra_obs],
    ]);
    if (o.motivo || o.diagnostico_presuntivo) {
      seccion(doc, 'Indicación clínica');
      parrafo(doc, 'Motivo clínico', o.motivo); parrafo(doc, 'Diagnóstico presuntivo / observaciones', o.diagnostico_presuntivo);
    }
    seccion(doc, `Resultados - ${r.plantilla_nombre}`);
    const tabla = valores.filter((v) => v.tipo !== 'texto'), textos = valores.filter((v) => v.tipo === 'texto');
    if (tabla.length) {
      tablaHead(doc);
      let sec = null, z = 0;
      for (const v of tabla) {
        if (doc.y + 16 > doc.page.height - 60) { doc.addPage(); doc.x = 42; doc.y = 50; tablaHead(doc); }
        if (v.seccion && v.seccion !== sec) {
          sec = v.seccion;
          doc.font('Helvetica-Bold').fontSize(8.5).fillColor(GRIS).text(L(sec), 45, doc.y + 2, { width: 500, lineBreak: false });
          doc.y += 14; z = 0;
        }
        const y = doc.y;
        if (z++ % 2) doc.rect(42, y - 1, 511, 15).fill('#f4f8fb');
        const alerta = !!v.flag;
        doc.fillColor(alerta ? '#c0392b' : '#111').font(alerta ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);
        const val = v.estado_param ? PARAM_EST[v.estado_param] : (v.valor_txt || '-');
        const celdas = [v.nombre, val, v.unidad, refTxt(v.ref_min, v.ref_max), v.flag === 'alto' ? 'ALTO' : v.flag === 'bajo' ? 'BAJO' : ''];
        celdas.forEach((t, i) => doc.text(L(t), COLS[i].x + 3, y + 2, { width: COLS[i].w - 4, height: 11, ellipsis: true }));
        doc.y = y + 15;
      }
      doc.fillColor('#111'); doc.x = 42;
      doc.font('Helvetica').fontSize(7.5).fillColor(GRIS)
        .text('Los valores fuera del intervalo configurado por la clínica se marcan como ALTO/BAJO; no constituyen un diagnóstico automático.', 42, doc.y + 3, { width: 511 });
      doc.y += 6;
    }
    for (const v of textos) parrafo(doc, v.nombre, v.estado_param ? PARAM_EST[v.estado_param] : v.valor_txt);
    if (r.observaciones) { seccion(doc, 'Observaciones'); parrafo(doc, '', r.observaciones); }
    if (r.interpretacion) { seccion(doc, 'Interpretación profesional'); parrafo(doc, '', r.interpretacion); }
    seccion(doc, 'Validación');
    datos(doc, [
      ['Registrado por', r.registrado_por_n], ['Fecha de registro', r.registrado],
      ['Validado por', borrador ? 'PENDIENTE DE VALIDACIÓN' : r.validado_por_n], ['Fecha de validación', borrador ? '-' : r.validado],
      ['Versión del informe', String(r.version)], ['Estado', borrador ? 'No validado' : (r.estado === 'reemplazado' ? 'Reemplazado por una versión posterior' : 'Validado')],
    ]);
    if (r.motivo_enmienda) parrafo(doc, 'Motivo de la enmienda (versión ' + r.version + ')', r.motivo_enmienda);
  }, { marca: borrador ? 'NO VALIDADO' : (r.estado === 'reemplazado' ? 'REEMPLAZADO' : ''), pie: `${clinica.nombre_clinica || ''}  -  Informe de laboratorio ${String(o.numero).padStart(5, '0')} v${r.version}` });
}

// ───────────────────────── CONSENTIMIENTOS ─────────────────────────
function pdfConsent(d) {
  const { clinica, doc: c, titulo, texto } = d;
  const num = String(c.numero).padStart(5, '0');
  const marca = c.estado === 'anulado' ? 'ANULADO' : c.estado === 'reemplazado' ? 'REEMPLAZADO' : ['borrador', 'pendiente'].includes(c.estado) ? 'NO FIRMADO' : c.estado === 'rechazado' ? 'RECHAZADO' : '';
  return pdfBuffer((doc) => {
    cabecera(doc, clinica, titulo, 'Documento N° ' + num);
    for (const linea of String(texto || '').split('\n')) {
      if (linea.startsWith('## ')) { seccion(doc, linea.slice(3)); continue; }
      if (!linea.trim()) { doc.y += 3; continue; }
      asegurar(doc, 24);
      doc.font('Helvetica').fontSize(10).fillColor('#111').text(L(linea), 42, doc.y, { width: 511, align: 'left' });
      doc.y += 2;
    }
    seccion(doc, 'Constancia y evidencia');
    const estadoTxt = { firmado: 'FIRMADO / ACEPTADO', rechazado: 'RECHAZADO por el propietario', pendiente: 'Pendiente de aceptación', borrador: 'Borrador', anulado: 'ANULADO', reemplazado: 'REEMPLAZADO' }[c.estado] || c.estado;
    datos(doc, [
      ['Estado', estadoTxt], ['Veterinario responsable', d.vet],
      ['Firmante', c.firmante_nombre], ['Identificación', c.firmante_identificacion],
      ['Relación con el paciente', c.firmante_relacion], ['Fecha y hora', c.fecha_evento],
      ['Mecanismo', c.firma_tipo === 'dibujada' ? 'Firma manuscrita digitalizada' : c.firma_tipo === 'aceptacion' ? 'Aceptación registrada en el sistema' : '-'],
      ['Registrado por (clínica)', c.registrado_por_n],
    ]);
    if (c.estado === 'rechazado' && c.rechazo_obs) parrafo(doc, 'Observaciones del rechazo', c.rechazo_obs);
    if (c.estado === 'anulado') parrafo(doc, 'Motivo de anulación', c.motivo_anulacion);
    if (c.firma_img && /^data:image\/png;base64,/.test(c.firma_img)) {
      try {
        asegurar(doc, 110);
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor(GRIS).text('FIRMA', 42, doc.y);
        const y = doc.y + 2;
        doc.image(Buffer.from(c.firma_img.split(',')[1], 'base64'), 42, y, { fit: [230, 90] });
        doc.rect(42, y, 230, 90).strokeColor('#c9d3dc').lineWidth(0.5).stroke();
        doc.y = y + 96;
      } catch (e) { /* imagen inválida: el documento queda sin firma gráfica */ }
    }
    asegurar(doc, 60);
    doc.font('Helvetica').fontSize(7.5).fillColor(GRIS);
    if (c.contenido_hash) doc.text(L('Huella (SHA-256) del contenido: ' + c.contenido_hash), 42, doc.y + 4, { width: 511 });
    if (c.firma_ip) doc.text(L('Dirección IP de registro: ' + c.firma_ip), 42, doc.y + 2, { width: 511 });
    doc.text('La firma manuscrita digitalizada o el mecanismo de aceptación registrado en este sistema no constituye firma electrónica certificada. La validez legal del documento debe ser confirmada por la clínica con asesoría jurídica.', 42, doc.y + 4, { width: 511 });
  }, { marca, pie: `${clinica.nombre_clinica || ''}  -  ${titulo}  -  N° ${num}` });
}

module.exports = { pdfBuffer, pdfLab, pdfConsent, sha256 };
