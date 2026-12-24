// el motor es SQLite en el navegador, aca se traduce lo comun de SQL Server para que se sienta igual
import { ESQUEMA, DATOS } from './datos.js';

let SQL = null;

export async function iniciar() {
    if (SQL) return SQL;
    SQL = await initSqlJs({ locateFile: f => 'vendor/' + f });
    return SQL;
}

// textos y comentarios se guardan aparte para que las reglas no los toquen
function proteger(sql) {
    const textos = [];
    let s = '';
    let i = 0;
    while (i < sql.length) {
        const c = sql[i];
        if (c === '-' && sql[i + 1] === '-') {
            while (i < sql.length && sql[i] !== '\n') i++;
            continue;
        }
        if (c === '/' && sql[i + 1] === '*') {
            const fin = sql.indexOf('*/', i + 2);
            const trozo = sql.slice(i, fin === -1 ? sql.length : fin + 2);
            s += trozo.replace(/[^\n]/g, ' ');
            i = fin === -1 ? sql.length : fin + 2;
            continue;
        }
        const conN = (c === 'N' || c === 'n') && sql[i + 1] === "'" && !/[\w]/.test(sql[i - 1] || '');
        if (c === "'" || conN) {
            let j = i + (conN ? 2 : 1);
            let valor = '';
            while (j < sql.length) {
                if (sql[j] === "'" && sql[j + 1] === "'") { valor += "'"; j += 2; continue; }
                if (sql[j] === "'") break;
                valor += sql[j++];
            }
            textos.push(valor);
            s += '\u0001' + (textos.length - 1) + '\u0001';
            i = j + 1;
            continue;
        }
        s += c;
        i++;
    }
    return { s, textos };
}

function restaurar(s, textos) {
    return s.replace(/\u0001(\d+)\u0001/g, (_, n) => "'" + textos[+n].replace(/'/g, "''") + "'");
}

const SIEMPRE_CORTA = /^(INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK|CREATE|ALTER|DROP|PRINT|TRUNCATE|DECLARE|GO|SAVE|EXEC|EXECUTE|SP_HELP|SP_COLUMNS)\b/i;

// SQL Server deja escribir sin punto y coma, por eso se corta tambien por renglon
function dividir(protegido) {
    const lotes = [];
    let actual = '';
    let prof = 0;
    const empuja = () => { if (actual.trim()) lotes.push(actual.trim()); actual = ''; };

    for (const renglon of protegido.split('\n')) {
        const limpio = renglon.trim();
        if (prof === 0 && actual.trim() && limpio) {
            const inicio = actual.trim();
            const ultimo = inicio.split('\n').filter(x => x.trim()).pop().trim();
            const empiezaUpdate = /^UPDATE\b/i.test(inicio);
            const esInsertSelect = /^INSERT\b/i.test(inicio) && !/\bVALUES\b/i.test(inicio);
            let corta = SIEMPRE_CORTA.test(limpio);
            if (/^SELECT\b/i.test(limpio)) {
                corta = !/(\bUNION|\bALL|\bEXCEPT|\bINTERSECT|\()$/i.test(ultimo) && !esInsertSelect && !/^WITH\b/i.test(inicio);
            }
            if (/^SET\b/i.test(limpio)) corta = !empiezaUpdate;
            if (corta) empuja();
        }
        for (const ch of renglon) {
            if (ch === '(') prof++;
            else if (ch === ')') prof = Math.max(0, prof - 1);
            else if (ch === ';' && prof === 0) { empuja(); continue; }
            actual += ch;
        }
        actual += '\n';
    }
    empuja();
    return lotes.filter(l => !/^GO$/i.test(l));
}

// mete LIMIT donde termina el select que tenia TOP, sirve tambien dentro de subconsultas
function quitarTop(s) {
    const re = /\bSELECT(\s+DISTINCT)?\s+TOP\s*\(?\s*(\d+)(?:\s*\))?(\s+PERCENT)?(\s+WITH\s+TIES)?/gi;
    const hallazgos = [];
    let m;
    while ((m = re.exec(s))) hallazgos.push({ i: m.index, largo: m[0].length, n: m[2], distinct: !!m[1], porciento: !!m[3], empates: !!m[4] });
    for (let k = hallazgos.length - 1; k >= 0; k--) {
        const h = hallazgos[k];
        let prof = 0;
        let fin = s.length;
        for (let j = h.i; j < s.length; j++) {
            if (s[j] === '(') prof++;
            else if (s[j] === ')') {
                if (prof === 0) { fin = j; break; }
                prof--;
            }
        }
        const cola = s.slice(h.i + h.largo, fin).replace(/\s+$/, '');
        if (/\bLIMIT\b/i.test(cola)) continue;
        const sel = 'SELECT ' + (h.distinct ? 'DISTINCT ' : '');
        // con PERCENT SQL Server redondea para arriba
        let n = h.porciento ? `(SELECT (COUNT(*) * ${h.n} + 99) / 100 FROM (${sel}${cola}))` : h.n;
        if (h.empates) {
            const orden = ordenDeAfuera(cola);
            if (!orden) throw new Error('TOP WITH TIES necesita un ORDER BY, si no SQL Server no sabe cuáles empatan. Es el error 1062.');
            // cuenta las filas que quedan dentro del puesto n, asi entran las que empatan con la ultima
            const rango = h.distinct
                // con DISTINCT se cuentan las filas ya sin repetir
                ? `SELECT RANK() OVER (ORDER BY ${orden.orden.replace(/\b\w+\.(?=[\w\[])/g, '')}) AS __puesto FROM (SELECT DISTINCT ${orden.cuerpo})`
                : `SELECT RANK() OVER (ORDER BY ${conExpresiones(orden.orden, orden.cuerpo)}) AS __puesto, ${orden.cuerpo}`;
            n = `(SELECT COUNT(*) FROM (${rango}) WHERE __puesto <= ${n})`;
        }
        s = s.slice(0, h.i) + sel + cola + ' LIMIT ' + n + (fin < s.length ? ' ' : '') + s.slice(fin);
    }
    return s;
}

// separa el ORDER BY del nivel de afuera de lo demas
function ordenDeAfuera(cola) {
    let prof = 0;
    for (let i = 0; i < cola.length; i++) {
        const c = cola[i];
        if (c === '(') prof++;
        else if (c === ')') prof--;
        else if (prof === 0 && !/\w/.test(cola[i - 1] || '')) {
            const m = /^ORDER\s+BY\s+/i.exec(cola.slice(i));
            if (m) return { cuerpo: cola.slice(0, i).trim(), orden: cola.slice(i + m[0].length).trim() };
        }
    }
    return null;
}

// dentro del RANK no se puede usar el alias del SELECT ni el numero de columna, se cambian por su expresion
function conExpresiones(orden, cuerpo) {
    const columnas = porComasCrudo(cuerpo.split(/\bFROM\b/i)[0]).map(c => {
        const m = /^\s*([\s\S]+?)\s+(?:AS\s+)?\[?([A-Za-z_]\w*)\]?\s*$/i.exec(c);
        return m ? { expr: m[1].trim(), alias: m[2].toLowerCase() } : { expr: c.trim(), alias: null };
    });
    return porComasCrudo(orden).map(o => {
        const m = /^\s*\[?(\w+)\]?(\s+(?:ASC|DESC))?\s*$/i.exec(o);
        if (!m) return o.trim();
        const sentido = m[2] || '';
        if (/^\d+$/.test(m[1]) && columnas[+m[1] - 1]) return columnas[+m[1] - 1].expr + sentido;
        const col = columnas.find(c => c.alias === m[1].toLowerCase());
        return col ? col.expr + sentido : o.trim();
    }).join(', ');
}

// CONVERT puede traer 2 o 3 argumentos y sql.js no deja funciones con argumentos variables
function reescribirConvert(s) {
    const re = /\b(TRY_)?CONVERT\s*\(/gi;
    let m;
    while ((m = re.exec(s))) {
        const ini = m.index + m[0].length;
        let prof = 0, fin = -1;
        const args = [];
        let desde = ini;
        for (let j = ini; j < s.length; j++) {
            const c = s[j];
            if (c === '(') prof++;
            else if (c === ')') {
                if (prof === 0) { fin = j; break; }
                prof--;
            } else if (c === ',' && prof === 0) { args.push(s.slice(desde, j)); desde = j + 1; }
        }
        if (fin === -1) break;
        args.push(s.slice(desde, fin));
        if (args.length < 2) continue;
        const tipo = args[0].trim().replace(/\s*\(.*\)$/, '');
        const nuevo = `${m[1] ? 'PROBAR' : ''}CONVERTIR('${tipo}', ${args[1].trim()}, ${args[2] ? args[2].trim() : 'NULL'})`;
        s = s.slice(0, m.index) + nuevo + s.slice(fin + 1);
        re.lastIndex = m.index + nuevo.length;
    }
    return s;
}

// SELECT Total = precio * 2 es la forma vieja de poner alias, se pasa a precio * 2 AS Total
function aliasConIgual(s) {
    const m = /^\s*SELECT\s+(DISTINCT\s+)?(TOP\s*\(?\s*\d+(?:\s*\))?(\s+PERCENT)?(\s+WITH\s+TIES)?\s+)?/i.exec(s);
    if (!m) return s;
    const ini = m[0].length;
    let prof = 0, fin = s.length;
    for (let i = ini; i < s.length; i++) {
        const c = s[i];
        if (c === '(') prof++;
        else if (c === ')') prof--;
        else if (prof === 0 && !/\w/.test(s[i - 1] || '') && /^(FROM|INTO)\b/i.test(s.slice(i))) { fin = i; break; }
    }
    const lista = s.slice(ini, fin);
    if (!/=/.test(lista)) return s;
    const items = porComasCrudo(lista).map(c => {
        const a = /^\s*(\[[^\]]+\]|[A-Za-z_]\w*)\s*=(?!=)\s*([\s\S]+?)\s*$/.exec(c);
        return a ? `${a[2]} AS ${a[1]}` : c.trim();
    });
    return s.slice(0, ini) + items.join(', ') + (fin < s.length ? ' ' : '') + s.slice(fin);
}

// busca el INTO de un SELECT INTO en el nivel de afuera
function buscarInto(s) {
    if (!/^\s*SELECT\b/i.test(s)) return null;
    let prof = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === '(') prof++;
        else if (c === ')') prof--;
        else if (prof === 0 && /\w/.test(c) && !/\w/.test(s[i - 1] || '')) {
            const resto = s.slice(i);
            if (/^FROM\b/i.test(resto)) return null;
            const m = /^INTO\s+([#\w\[\]\.]+)\s*/i.exec(resto);
            if (m) return { i, fin: i + m[0].length, tabla: m[1] };
        }
    }
    return null;
}

// SELECT ... INTO nueva FROM ... crea la tabla con lo que trae la consulta
function selectInto(s) {
    const h = buscarInto(s);
    if (!h) return s;
    const temporal = /^\[?#/.test(h.tabla) ? 'TEMP ' : '';
    return `CREATE ${temporal}TABLE ${h.tabla} AS ` + s.slice(0, h.i).replace(/\s+$/, ' ') + s.slice(h.fin);
}

export function intoDe(lote) {
    const h = buscarInto(proteger(lote).s);
    return h ? limpiaNombre(h.tabla) : null;
}

// tablas con alias de un FROM con JOIN, mas las condiciones de cada ON
function piezasFrom(from, cualquierJoin = false) {
    const corte = cualquierJoin ? /\b(?:(?:LEFT|RIGHT|FULL)(?:\s+OUTER)?\s+|INNER\s+|CROSS\s+)?JOIN\b/i : /\b(?:INNER\s+)?JOIN\b/i;
    const trozos = from.split(corte);
    if (!cualquierJoin && /\b(LEFT|RIGHT|FULL|CROSS)\b\s*$/i.test(trozos.slice(0, -1).join(' '))) return null;
    const piezas = [];
    for (const t of trozos) {
        const m = /^\s*([\w\[\]\.]+)(?:\s+(?:AS\s+)?(?!ON\b)(\w+))?(?:\s+ON\s+([\s\S]+))?$/i.exec(t.trim());
        if (!m) return null;
        const tabla = limpiaNombre(m[1]);
        piezas.push({ tabla, alias: m[2] || tabla, on: m[3] ? m[3].trim() : null });
    }
    return piezas;
}

// UPDATE alias SET ... FROM tabla alias JOIN ... como en SQL Server
function updateConJoin(s) {
    const m = /^\s*UPDATE\s+([\w\[\]\.]+)\s+SET\s+([\s\S]+?)\s+FROM\s+([\s\S]+?)(?:\s+WHERE\s+([\s\S]+))?\s*$/i.exec(s);
    if (!m) return s;
    const objetivo = limpiaNombre(m[1]).toLowerCase();
    const piezas = piezasFrom(m[3]);
    if (!piezas) return s;
    const base = piezas.find(p => p.alias.toLowerCase() === objetivo) || piezas.find(p => p.tabla.toLowerCase() === objetivo);
    if (!base) return s;
    const otras = piezas.filter(p => p !== base);
    const condiciones = piezas.map(p => p.on).filter(Boolean).map(c => '(' + c + ')');
    if (m[4]) condiciones.push('(' + m[4] + ')');
    // en SQLite la columna del SET va sin alias
    const sets = porComasCrudo(m[2]).map(a => a.replace(/^\s*[\w\[\]]+\.([\w\[\]]+)\s*=/, '$1 ='));
    let r = `UPDATE ${base.tabla} AS ${base.alias} SET ${sets.join(', ')}`;
    if (otras.length) r += ' FROM ' + otras.map(p => `${p.tabla} AS ${p.alias}`).join(', ');
    if (condiciones.length) r += ' WHERE ' + condiciones.join(' AND ');
    return r;
}

// DELETE alias FROM tabla alias JOIN ... se vuelve un DELETE por rowid
function deleteConJoin(s) {
    const m = /^\s*DELETE\s+(?!FROM\b)([\w\[\]\.]+)\s+FROM\s+([\s\S]+)$/i.exec(s);
    if (!m) return s;
    const objetivo = limpiaNombre(m[1]).toLowerCase();
    const resto = m[2];
    const desde = resto.split(/\bWHERE\b/i)[0];
    // aca sirve cualquier join porque el FROM se copia entero en la subconsulta
    const piezas = piezasFrom(desde, true);
    const base = piezas && (piezas.find(p => p.alias.toLowerCase() === objetivo) || piezas.find(p => p.tabla.toLowerCase() === objetivo));
    if (!base) return s;
    return `DELETE FROM ${base.tabla} WHERE rowid IN (SELECT ${base.alias}.rowid FROM ${resto})`;
}

function porComasCrudo(t) {
    const r = [];
    let prof = 0, act = '';
    for (const c of t) {
        if (c === '(') prof++;
        if (c === ')') prof--;
        if (c === ',' && prof === 0) { r.push(act); act = ''; continue; }
        act += c;
    }
    if (act.trim()) r.push(act);
    return r;
}

function traducir(lote) {
    let s = lote;
    // en SQL Server las comillas dobles son nombres, no textos, SQLite los dejaria pasar como texto
    s = s.replace(/"([^"]*)"/g, '[$1]');
    s = s.replace(/\bWITH\s*\(\s*NOLOCK\s*\)/gi, '');
    // las tablas con # son temporales, en SQLite el nombre va entre corchetes
    s = s.replace(/(^|[^\w\[#])(##?\w+)/g, '$1[$2]');
    s = aliasConIgual(s);
    s = selectInto(s);
    s = s.replace(/^SET\s+IDENTITY_INSERT\b.*$/gim, '');
    s = s.replace(/\bBEGIN\s+TRAN(SACTION)?\b(\s+\w+)?/gi, 'BEGIN TRANSACTION');
    s = s.replace(/\bCOMMIT\s+TRAN(SACTION)?\b(\s+\w+)?/gi, 'COMMIT');
    s = s.replace(/\bROLLBACK\s+TRAN(SACTION)?\b(\s+\w+)?/gi, 'ROLLBACK');
    s = s.replace(/^\s*PRINT\s+(.+)$/i, 'SELECT $1 AS [Mensaje]');
    s = s.replace(/\bTRUNCATE\s+TABLE\b/gi, 'DELETE FROM');
    s = s.replace(/\bALTER\s+TABLE\s+(\S+)\s+ADD\s+(?!COLUMN\b)/gi, 'ALTER TABLE $1 ADD COLUMN ');
    s = s.replace(/\b(GETDATE|SYSDATETIME|GETUTCDATE)\s*\(\s*\)/gi, "datetime('now','localtime')");
    s = s.replace(/\bCURRENT_TIMESTAMP\b/gi, "datetime('now','localtime')");
    s = s.replace(/@@ROWCOUNT\b/gi, 'changes()');
    s = s.replace(/\b(SCOPE_IDENTITY\s*\(\s*\)|@@IDENTITY\b)/gi, 'last_insert_rowid()');
    s = s.replace(/\bISNULL\s*\(/gi, 'IFNULL(');
    s = s.replace(/\bLEN\s*\(/gi, 'LENGTH(');
    s = s.replace(/\bLEFT\s*\(/gi, 'IZQ(');
    s = s.replace(/\bRIGHT\s*\(/gi, 'DER(');
    s = s.replace(/\b(DATEDIFF|DATEADD|DATEPART|DATENAME)\s*\(\s*(\w+)\s*,/gi, "$1('$2',");
    s = s.replace(/\bTRY_CAST\s*\(\s*([^()]+?)\s+AS\s+(\w+(?:\s*\([^)]*\))?)\s*\)/gi, 'TRY_CONVERT($2, $1)');
    s = s.replace(/\bCOUNT_BIG\s*\(/gi, 'COUNT(');
    s = reescribirConvert(s);
    s = s.replace(/\bCAST\s*\(\s*([^()]+?)\s+AS\s+DATE\s*\)/gi, 'date($1)');
    s = s.replace(/\bCAST\s*\(\s*([^()]+?)\s+AS\s+DATETIME2?\s*\)/gi, 'datetime($1)');
    // sumar textos con + es de SQL Server, en SQLite se une con dos barras
    s = s.replace(/(\u0001\d+\u0001)\s*\+/g, '$1 ||').replace(/\+\s*(\u0001\d+\u0001)/g, '|| $1');

    if (/^\s*UPDATE\b/i.test(s) && /\bFROM\b/i.test(s)) s = updateConJoin(s);
    if (/^\s*DELETE\s+(?!FROM\b)\w/i.test(s)) s = deleteConJoin(s);
    // un default con funcion en SQLite necesita parentesis
    s = s.replace(/\bDEFAULT\s+(datetime\('now','localtime'\))/gi, 'DEFAULT ($1)');

    s = s.replace(/^\s*CREATE\s+TABLE\s+(\[#)/i, 'CREATE TEMP TABLE $1');
    if (/^\s*CREATE\s+(TEMP\s+)?TABLE\b/i.test(s)) {
        s = s.replace(/\bINT\s+IDENTITY\s*\(\s*\d+\s*,\s*\d+\s*\)\s+PRIMARY\s+KEY\b/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT');
        s = s.replace(/\bIDENTITY\s*\(\s*\d+\s*,\s*\d+\s*\)/gi, '');
        // SQL Server por defecto no distingue mayusculas, asi se parece
        s = s.replace(/\bN?(VAR)?CHAR\s*\(\s*(\d+|MAX)\s*\)/gi, 'TEXT COLLATE NOCASE');
    }

    s = s.replace(/\bOFFSET\s+(\d+)\s+ROWS?\s+FETCH\s+(NEXT|FIRST)\s+(\d+)\s+ROWS?\s+ONLY\b/gi, 'LIMIT $3 OFFSET $1');
    s = quitarTop(s);
    return s;
}

function aFecha(v) {
    if (v === null || v === undefined) return null;
    const t = String(v);
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(t);
    if (!m) return null;
    return { a: +m[1], m: +m[2], d: +m[3], h: +(m[4] || 0), mi: +(m[5] || 0), s: +(m[6] || 0), conHora: !!m[4] };
}
const dos = n => String(n).padStart(2, '0');
function fechaTexto(f, conHora) {
    const base = f.a + '-' + dos(f.m) + '-' + dos(f.d);
    return conHora ? base + ' ' + dos(f.h) + ':' + dos(f.mi) + ':' + dos(f.s) : base;
}
const PARTE = p => {
    p = String(p).toLowerCase();
    if (['year', 'yy', 'yyyy'].includes(p)) return 'year';
    if (['month', 'mm', 'm'].includes(p)) return 'month';
    if (['day', 'dd', 'd', 'dayofyear', 'dy'].includes(p)) return 'day';
    if (['hour', 'hh'].includes(p)) return 'hour';
    if (['minute', 'mi', 'n'].includes(p)) return 'minute';
    if (['week', 'wk', 'ww'].includes(p)) return 'week';
    if (['weekday', 'dw'].includes(p)) return 'weekday';
    return 'day';
};
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

// sql.js toma la cantidad de argumentos de la funcion, para los opcionales se registra varias veces
function conOpcionales(db, nombre, fn, desde, hasta) {
    for (let k = desde; k <= hasta; k++) {
        const f = (...a) => fn(...a);
        Object.defineProperty(f, 'length', { value: k });
        db.create_function(nombre, f);
    }
}

function funciones(db) {
    db.create_function('IZQ', (t, n) => t === null ? null : String(t).slice(0, Math.max(0, n)));
    db.create_function('DER', (t, n) => t === null ? null : (n <= 0 ? '' : String(t).slice(-n)));
    db.create_function('CHARINDEX', (busca, t) => t === null ? null : String(t).toLowerCase().indexOf(String(busca).toLowerCase()) + 1);
    db.create_function('YEAR', v => { const f = aFecha(v); return f ? f.a : null; });
    db.create_function('MONTH', v => { const f = aFecha(v); return f ? f.m : null; });
    db.create_function('DAY', v => { const f = aFecha(v); return f ? f.d : null; });
    // los de SQLite no le hacen mayuscula a las tildes
    db.create_function('UPPER', t => t === null ? null : String(t).toLocaleUpperCase('es'));
    db.create_function('LOWER', t => t === null ? null : String(t).toLocaleLowerCase('es'));
    db.create_function('NEWID', () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(16).slice(2)).toUpperCase());
    db.create_function('CEILING', v => v === null ? null : Math.ceil(v));
    db.create_function('FLOOR', v => v === null ? null : Math.floor(v));
    db.create_function('DATEDIFF', (p, a, b) => {
        const x = aFecha(a), y = aFecha(b);
        if (!x || !y) return null;
        const parte = PARTE(p);
        if (parte === 'year') return y.a - x.a;
        if (parte === 'month') return (y.a - x.a) * 12 + (y.m - x.m);
        const dx = Date.UTC(x.a, x.m - 1, x.d), dy = Date.UTC(y.a, y.m - 1, y.d);
        const dias = Math.round((dy - dx) / 86400000);
        if (parte === 'week') return Math.floor(dias / 7);
        if (parte === 'hour') return dias * 24 + (y.h - x.h);
        if (parte === 'minute') return (dias * 24 + (y.h - x.h)) * 60 + (y.mi - x.mi);
        return dias;
    });
    db.create_function('DATEADD', (p, n, v) => {
        const f = aFecha(v);
        if (!f) return null;
        const d = new Date(Date.UTC(f.a, f.m - 1, f.d, f.h, f.mi, f.s));
        const parte = PARTE(p);
        if (parte === 'year' || parte === 'month') {
            // como SQL Server, el 31 mas un mes cae en el ultimo dia del mes
            const meses = parte === 'year' ? n * 12 : n;
            const total = (f.a * 12 + f.m - 1) + meses;
            const a = Math.floor(total / 12), mes = total % 12;
            const ultimo = new Date(Date.UTC(a, mes + 1, 0)).getUTCDate();
            d.setUTCFullYear(a, mes, Math.min(f.d, ultimo));
        }
        else if (parte === 'week') d.setUTCDate(d.getUTCDate() + n * 7);
        else if (parte === 'hour') d.setUTCHours(d.getUTCHours() + n);
        else if (parte === 'minute') d.setUTCMinutes(d.getUTCMinutes() + n);
        else d.setUTCDate(d.getUTCDate() + n);
        return fechaTexto({ a: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() }, f.conHora);
    });
    db.create_function('DATEPART', (p, v) => {
        const f = aFecha(v);
        if (!f) return null;
        const parte = PARTE(p);
        if (parte === 'year') return f.a;
        if (parte === 'month') return f.m;
        if (parte === 'hour') return f.h;
        if (parte === 'minute') return f.mi;
        if (parte === 'weekday') return new Date(Date.UTC(f.a, f.m - 1, f.d)).getUTCDay() + 1;
        return f.d;
    });
    db.create_function('DATENAME', (p, v) => {
        const f = aFecha(v);
        if (!f) return null;
        const parte = PARTE(p);
        if (parte === 'month') return MESES[f.m - 1];
        if (parte === 'weekday') return DIAS[new Date(Date.UTC(f.a, f.m - 1, f.d)).getUTCDay()];
        return String(parte === 'year' ? f.a : f.d);
    });
    db.create_function('SPACE', n => n === null ? null : ' '.repeat(Math.max(0, n)));
    db.create_function('ASCII', t => t === null || t === '' ? null : String(t).charCodeAt(0));
    db.create_function('QUOTENAME', t => t === null ? null : '[' + String(t).replace(/\]/g, ']]') + ']');
    db.create_function('ISNUMERIC', t => t !== null && String(t).trim() !== '' && !isNaN(Number(t)) ? 1 : 0);
    db.create_function('STUFF', (t, ini, largo, nuevo) => {
        if (t === null || ini < 1 || ini > String(t).length) return null;
        const x = String(t);
        return x.slice(0, ini - 1) + (nuevo === null ? '' : String(nuevo)) + x.slice(ini - 1 + largo);
    });
    db.create_function('TRANSLATE', (t, de, a) => {
        if (t === null) return null;
        return [...String(t)].map(c => { const i = String(de).indexOf(c); return i >= 0 ? String(a)[i] : c; }).join('');
    });
    // el patron es el mismo del LIKE, con % y guion bajo
    db.create_function('PATINDEX', (patron, t) => {
        if (t === null || patron === null) return null;
        let p = String(patron);
        const libreInicio = p.startsWith('%'), libreFin = p.endsWith('%') && p.length > 1;
        p = p.replace(/^%/, '').replace(/%$/, '');
        const cuerpo = p.replace(/\[[^\]]*\]|%|_|[.*+?^${}()|\\]/g, x => x[0] === '[' ? x : x === '%' ? '[\\s\\S]*?' : x === '_' ? '[\\s\\S]' : '\\' + x);
        const m = new RegExp((libreInicio ? '' : '^') + cuerpo + (libreFin ? '' : '$'), 'i').exec(String(t));
        return m ? m.index + 1 : 0;
    });
    conOpcionales(db, 'EOMONTH', (v, n) => {
        const f = aFecha(v);
        if (!f) return null;
        const d = new Date(Date.UTC(f.a, f.m + (n || 0), 0));
        return fechaTexto({ a: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() }, false);
    }, 1, 2);
    db.create_function('DATEFROMPARTS', (a, m, d) => {
        if (a === null || m === null || d === null) return null;
        const x = new Date(Date.UTC(a, m - 1, d));
        // sql.js solo pasa el mensaje si se lanza como texto
        if (x.getUTCMonth() !== m - 1 || m < 1 || m > 12) throw 'No se puede armar esa fecha, el mes o el día no existen. En SQL Server es el error 289.';
        return fechaTexto({ a, m, d }, false);
    });
    conOpcionales(db, 'STR', (n, largo, dec) => {
        if (n === null) return null;
        const t = Number(n).toFixed(dec || 0);
        const l = largo || 10;
        return t.length > l ? '*'.repeat(l) : t.padStart(l);
    }, 1, 3);
    conOpcionales(db, 'CHOOSE', (i, ...v) => (i >= 1 && i <= v.length ? v[i - 1] : null), 2, 12);
    db.create_function('FORMAT', (v, formato) => {
        if (v === null) return null;
        const f = String(formato);
        const num = /^([NFPC])(\d*)$/i.exec(f);
        if (num && !isNaN(Number(v))) {
            const tipo = num[1].toUpperCase(), dec = num[2] === '' ? 2 : +num[2];
            const n = tipo === 'P' ? Number(v) * 100 : Number(v);
            const texto = n.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec, useGrouping: tipo !== 'F' });
            return tipo === 'P' ? texto + '%' : tipo === 'C' ? 'Q' + texto : texto;
        }
        const d = aFecha(v);
        if (d) return f.replace(/yyyy|yy|MMMM|MM|dd|HH|mm|ss/g, x => ({ yyyy: d.a, yy: dos(d.a % 100), MMMM: MESES[d.m - 1], MM: dos(d.m), dd: dos(d.d), HH: dos(d.h), mm: dos(d.mi), ss: dos(d.s) })[x]);
        return String(v);
    });
    db.create_function('PROBARCONVERTIR', (tipo, v, estilo) => {
        if (v === null) return null;
        const t = String(tipo).toUpperCase();
        const x = String(v).trim();
        if ((t === 'INT' || t === 'BIGINT' || t === 'SMALLINT') && !/^[-+]?\d+$/.test(x)) return null;
        if ((t === 'DECIMAL' || t === 'NUMERIC' || t === 'MONEY' || t === 'FLOAT') && (x === '' || isNaN(Number(x)))) return null;
        if ((t === 'DATE' || t.startsWith('DATETIME')) && !aFecha(v)) return null;
        return convertir(tipo, v, estilo);
    });
    db.create_function('CONVERTIR', (tipo, v, estilo) => convertir(tipo, v, estilo));
}

function convertir(tipo, v, estilo) {
    if (v === null) return null;
    const t = String(tipo).toUpperCase();
    if (t.includes('CHAR')) {
        const f = aFecha(v);
        if (f && estilo !== undefined && estilo !== null) {
            if (estilo == 103) return dos(f.d) + '/' + dos(f.m) + '/' + f.a;
            if (estilo == 101) return dos(f.m) + '/' + dos(f.d) + '/' + f.a;
            if (estilo == 23) return fechaTexto(f, false);
            if (estilo == 120) return fechaTexto(f, true);
            if (estilo == 108) return dos(f.h) + ':' + dos(f.mi) + ':' + dos(f.s);
        }
        return typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(2) : String(v);
    }
    if (t === 'INT' || t === 'BIGINT' || t === 'SMALLINT') return parseInt(v, 10);
    if (t === 'DECIMAL' || t === 'NUMERIC' || t === 'MONEY' || t === 'FLOAT') return Number(v);
    if (t === 'DATE') { const f = aFecha(v); return f ? fechaTexto(f, false) : null; }
    if (t.startsWith('DATETIME')) { const f = aFecha(v); return f ? fechaTexto(f, true) : null; }
    return v;
}

// funciones que si son de SQL Server pero que el motor todavia no tiene
const FALTAN = ['TRY_PARSE', 'PARSE', 'STRING_SPLIT', 'OPENJSON', 'JSON_VALUE', 'JSON_QUERY', 'SOUNDEX', 'DIFFERENCE', 'DATETRUNC',
    'DATEDIFF_BIG', 'DATETIMEFROMPARTS', 'TIMEFROMPARTS', 'SWITCHOFFSET', 'TODATETIMEOFFSET', 'STRING_ESCAPE', 'HASHBYTES', 'CHECKSUM',
    'OBJECT_ID', 'DB_NAME', 'USER_NAME', 'SUSER_SNAME', 'HOST_NAME', 'APP_NAME', 'ERROR_MESSAGE', 'ERROR_NUMBER', 'ERROR_LINE', 'NCHAR',
    'STDEVP', 'VARP', 'GROUPING', 'PERCENTILE_CONT', 'PERCENTILE_DISC', 'ISDATE', 'FORMATMESSAGE', 'COMPRESS', 'DECOMPRESS'];

// los errores de SQLite dichos como los diria un compa, con el numero de SQL Server cuando aplica
export function explicarError(msg) {
    let m;
    if ((m = /no such table: (\S+)/i.exec(msg))) return `No existe la tabla ${m[1]}. Revisa cómo se escribe, las tablas son categorias, productos, clientes, ventas y detalle_venta. En SQL Server es el error 208.`;
    if ((m = /no such column: (\S+)/i.exec(msg))) return `No existe la columna ${m[1]}. Revisa el nombre o si le falta el alias de la tabla adelante. En SQL Server es el error 207.`;
    if ((m = /ambiguous column name: (\S+)/i.exec(msg))) return `La columna ${m[1]} existe en más de una tabla. Ponle adelante el alias, por ejemplo p.${m[1]}. En SQL Server es el error 209.`;
    if (/FOREIGN KEY constraint failed/i.test(msg)) return 'No se puede. Hay otros registros que dependen de este por una llave foránea, o el valor que pusiste no existe en la otra tabla. En SQL Server es el error 547.';
    if ((m = /NOT NULL constraint failed: (\S+)/i.exec(msg))) return `La columna ${m[1].split('.').pop()} no acepta vacíos, tienes que mandarle un valor. En SQL Server es el error 515.`;
    if (/UNIQUE constraint failed|PRIMARY KEY/i.test(msg)) return 'Ese valor ya existe y la llave no deja repetirlo. En SQL Server es el error 2627.';
    if ((m = /table (\S+) already exists/i.exec(msg))) return `Ya existe una tabla que se llama ${m[1].replace(/["\[\]]/g, '')}. Para hacer otro respaldo ponle otro nombre o bórrala antes con DROP TABLE. En SQL Server es el error 2714.`;
    if ((m = /wrong number of arguments to function (\w+)/i.exec(msg))) return `A ${m[1]} le mandaste más o menos valores de los que lleva. Revisa las comas dentro del paréntesis. En SQL Server es el error 174.`;
    if ((m = /no such function: (\S+)/i.exec(msg)) && FALTAN.includes(m[1].toUpperCase())) return `${m[1].toUpperCase()} sí existe en SQL Server, pero aquí todavía no está. Por ahora resuélvelo con otras funciones o pruébala directo en tu SSMS.`;
    if ((m = /no such function: (\S+)/i.exec(msg))) return `'${m[1]}' no es una función que conozca SQL Server. Revisa cómo se escribe. En SQL Server es el error 195.`;
    if (/misuse of aggregate/i.test(msg)) return 'No puedes usar COUNT, SUM o AVG dentro del WHERE. Para filtrar grupos ya contados se usa HAVING.';
    if (/GROUP BY clause is required before HAVING|HAVING clause on a non-aggregate/i.test(msg)) return 'HAVING filtra grupos, entonces necesita un GROUP BY antes.';
    if (/incomplete input/i.test(msg)) return 'La consulta quedó incompleta. Revisa que no falte cerrar un paréntesis o una comilla.';
    if (/unrecognized token/i.test(msg)) return 'Hay un símbolo que no se reconoce. Revisa las comillas, en SQL los textos van con comilla simple.';
    if (/cannot start a transaction within a transaction/i.test(msg)) return 'Ya hay una transacción abierta. Ciérrala con COMMIT o ROLLBACK antes de abrir otra.';
    if (/cannot (commit|rollback) - no transaction is active/i.test(msg)) return 'No hay ninguna transacción abierta. Primero va BEGIN TRAN.';
    if (/(\d+) values for (\d+) columns/i.test(msg)) return 'La cantidad de valores no cuadra con la cantidad de columnas del INSERT.';
    if (/table \S+ has (\d+) columns but (\d+) values were supplied/i.test(msg)) return 'La tabla tiene más columnas de las que mandaste. Pon la lista de columnas después del nombre de la tabla.';
    if ((m = /near "([^"]*)": syntax error/i.exec(msg))) return `Error de sintaxis cerca de "${m[1]}". Revisa comas, comillas y el orden de las partes. En SQL Server es el error 102.`;
    return msg;
}

// funciones de MySQL o SQLite que en SQL Server no existen, con la que se usa en su lugar
const DE_OTRO_LADO = {
    LENGTH: 'LEN(texto)', CHAR_LENGTH: 'LEN(texto)', IFNULL: 'ISNULL(columna, valor)', NVL: 'ISNULL(columna, valor)',
    SUBSTR: 'SUBSTRING(texto, inicio, largo)', INSTR: "CHARINDEX('busca', texto)", LOCATE: "CHARINDEX('busca', texto)",
    NOW: 'GETDATE()', CURDATE: 'CAST(GETDATE() AS DATE)', SYSDATE: 'GETDATE()', GROUP_CONCAT: "STRING_AGG(columna, ', ')",
    DATE_FORMAT: 'CONVERT(VARCHAR(10), fecha, 103)', STRFTIME: 'CONVERT(VARCHAR(10), fecha, 103)', RANDOM: 'NEWID() o RAND()',
    TOTAL: 'SUM(columna)', PRINTF: 'FORMAT o CONVERT'
};

function revisarFunciones(protegido) {
    const re = /(^|[^\w.\[])([A-Za-z_]+)\s*\(/g;
    let m;
    while ((m = re.exec(protegido))) {
        const f = m[2].toUpperCase();
        // un nombre de tabla seguido de parentesis no es funcion
        if (/\b(INTO|TABLE|REFERENCES|JOIN|FROM|UPDATE)\s*$/i.test(protegido.slice(0, m.index + m[1].length))) continue;
        if (DE_OTRO_LADO[f]) return `'${m[2]}' no existe en SQL Server, eso es de MySQL o SQLite. Aquí se usa ${DE_OTRO_LADO[f]}. Es el error 195.`;
    }
    return null;
}

// EXEC sp_help tabla, para ver las columnas sin salirse del editor
const TIPOS = new WeakMap();

function guardarTipos(db, lote) {
    const m = /^\s*CREATE\s+TABLE\s+([#\w\[\]\.]+)\s*\(([\s\S]*)\)\s*$/i.exec(lote);
    if (!m) return;
    if (!TIPOS.has(db)) TIPOS.set(db, {});
    const cols = {};
    for (const def of porComasCrudo(m[2])) {
        const c = /^\s*\[?(\w+)\]?\s+(\w+(?:\s*\([^)]*\))?)(\s+IDENTITY\b)?/i.exec(def);
        if (!c || /^(PRIMARY|FOREIGN|CONSTRAINT|UNIQUE|CHECK)$/i.test(c[1])) continue;
        cols[c[1].toLowerCase()] = c[2].replace(/\s+/g, '').toLowerCase() + (c[3] ? ' identity' : '');
    }
    TIPOS.get(db)[limpiaNombre(m[1]).toLowerCase()] = cols;
}

function esSpHelp(lote) {
    return /^\s*(?:EXEC(?:UTE)?\s+)?(?:dbo\.)?(sp_help|sp_columns)\b\s*(.*?)\s*$/is.exec(lote);
}

function spHelp(db, nombre) {
    const tablas = db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' UNION ALL SELECT name FROM sqlite_temp_master WHERE type = 'table' ORDER BY 1");
    const lista = tablas.length ? tablas[0].values.map(v => v[0]) : [];
    if (!nombre) return [{ columnas: ['Name', 'Owner', 'Object_type'], filas: lista.map(t => [t, 'dbo', 'user table']) }];
    const tabla = lista.find(t => t.toLowerCase() === nombre.toLowerCase());
    if (!tabla) throw new Error(`No existe ningún objeto que se llame ${nombre}. Revisa el nombre, las tablas son ${lista.join(', ')}. En SQL Server es el error 15009.`);
    const tipos = (TIPOS.get(db) || {})[tabla.toLowerCase()] || {};
    const info = db.exec(`PRAGMA table_info([${tabla}])`)[0];
    const salida = [{
        columnas: ['Column_name', 'Type', 'Nullable', 'Default'],
        filas: info.values.map(([, col, tipo, noNulo, def, llave]) => [col, tipos[col.toLowerCase()] || String(tipo).toLowerCase(), noNulo || llave ? 'no' : 'yes', def === null ? null : String(def).replace(/\(?datetime\('now','localtime'\)\)?/i, '(getdate())')])
    }];
    const llaves = info.values.filter(v => v[5]).map(v => v[1]);
    if (llaves.length) salida.push({ columnas: ['index_name', 'index_keys'], filas: [['PK_' + tabla, llaves.join(', ')]] });
    const fk = [];
    for (const otra of lista) {
        const r = db.exec(`PRAGMA foreign_key_list([${otra}])`);
        if (!r.length) continue;
        for (const v of r[0].values) {
            const [, , destino, desde, hacia] = v;
            if (otra === tabla) fk.push([`FK_${tabla}_${destino}`, `${desde} REFERENCES ${destino} (${hacia || 'id'})`]);
            else if (destino.toLowerCase() === tabla.toLowerCase()) fk.push([`Table is referenced by ${otra}`, `${otra}.${desde}`]);
        }
    }
    if (fk.length) salida.push({ columnas: ['constraint_name', 'constraint_keys'], filas: fk });
    return salida;
}

// separa un select en sus partes, solo en el nivel de afuera
export function partes(sql) {
    const { s, textos } = proteger(sql);
    const t = s.trim().replace(/;\s*$/, '');
    const marcas = {};
    let prof = 0;
    const re = /(SELECT|FROM|WHERE|GROUP\s+BY|HAVING|ORDER\s+BY|UNION|EXCEPT|INTERSECT)\b/iy;
    for (let i = 0; i < t.length; i++) {
        const c = t[i];
        if (c === '(') { prof++; continue; }
        if (c === ')') { prof--; continue; }
        if (prof !== 0 || /\w/.test(t[i - 1] || '')) continue;
        re.lastIndex = i;
        const m = re.exec(t);
        if (!m) continue;
        const clave = m[1].toUpperCase().replace(/\s+/g, ' ');
        if (['UNION', 'EXCEPT', 'INTERSECT'].includes(clave)) return null;
        if (!(clave in marcas)) marcas[clave] = { i, fin: i + m[0].length };
        i += m[0].length - 1;
    }
    if (!marcas.SELECT || marcas.SELECT.i !== 0) return null;
    const orden = Object.entries(marcas).sort((a, b) => a[1].i - b[1].i);
    const p = {};
    orden.forEach(([k, v], idx) => {
        const hasta = idx + 1 < orden.length ? orden[idx + 1][1].i : t.length;
        p[k] = restaurar(t.slice(v.fin, hasta).trim(), textos);
    });
    let sel = p.SELECT || '';
    const out = { distinct: false, top: null, select: '', from: p.FROM || '', where: p.WHERE || '', groupBy: p['GROUP BY'] || '', having: p.HAVING || '', orderBy: p['ORDER BY'] || '' };
    let m;
    if ((m = /^DISTINCT\b\s*/i.exec(sel))) { out.distinct = true; sel = sel.slice(m[0].length); }
    if ((m = /^TOP\s*\(?\s*(\d+)(?:\s*\))?(\s+PERCENT)?(\s+WITH\s+TIES)?\s*/i.exec(sel))) {
        out.top = +m[1];
        out.porciento = !!m[2];
        out.empates = !!m[3];
        sel = sel.slice(m[0].length);
    }
    if ((m = /\s+INTO\s+([#\w\[\]\.]+)\s*$/i.exec(sel))) { out.into = limpiaNombre(m[1]); sel = sel.slice(0, m.index); }
    out.select = sel;
    return out;
}

// divide por comas de afuera, para listas de columnas
export function porComas(t) {
    const r = [];
    let prof = 0, act = '';
    const { s, textos } = proteger(t);
    for (const c of s) {
        if (c === '(') prof++;
        if (c === ')') prof--;
        if (c === ',' && prof === 0) { r.push(restaurar(act.trim(), textos)); act = ''; continue; }
        act += c;
    }
    if (act.trim()) r.push(restaurar(act.trim(), textos));
    return r;
}

const AGREGADO = /\b(COUNT|SUM|AVG|MIN|MAX)\s*\(/i;
const norm = x => x.replace(/\s+/g, '').replace(/[\[\]]/g, '').toLowerCase();

// SQLite deja pasar columnas sueltas con GROUP BY, SQL Server no, asi que se revisa aca
// quita lo que va entre parentesis con SELECT, para no confundir un COUNT de una subconsulta
function sinSubconsultas(t) {
    let r = '', prof = 0, dentro = -1;
    for (let i = 0; i < t.length; i++) {
        const c = t[i];
        if (c === '(') {
            if (dentro < 0 && /^\(\s*SELECT\b/i.test(t.slice(i))) dentro = prof;
            prof++;
            if (dentro >= 0) continue;
        } else if (c === ')') {
            prof--;
            if (dentro >= 0) {
                if (prof === dentro) { dentro = -1; r += '0'; }
                continue;
            }
        } else if (dentro >= 0) continue;
        r += c;
    }
    return r;
}

// COUNT o SUM con OVER no agrupan, trabajan fila por fila
function sinVentanas(c) {
    let m;
    while ((m = /\bOVER\s*\(/i.exec(c))) {
        let prof = 0, fin = c.length;
        for (let j = m.index + m[0].length - 1; j < c.length; j++) {
            if (c[j] === '(') prof++;
            else if (c[j] === ')' && --prof === 0) { fin = j + 1; break; }
        }
        let ini = m.index - 1;
        while (ini >= 0 && /\s/.test(c[ini])) ini--;
        if (c[ini] === ')') {
            prof = 0;
            for (; ini >= 0; ini--) {
                if (c[ini] === ')') prof++;
                else if (c[ini] === '(' && --prof === 0) break;
            }
            while (ini > 0 && /\w/.test(c[ini - 1])) ini--;
        }
        c = c.slice(0, Math.max(ini, 0)) + '0' + c.slice(fin);
    }
    return c;
}

function revisarAgrupado(lote) {
    if (!/^\s*SELECT\b/i.test(lote)) return null;
    const p = partes(lote);
    if (!p || !p.select) return null;
    const crudas = porComas(p.select);
    const aliasDe = c => (/^\s*\[?([A-Za-z_][^\]=]*?)\]?\s*=(?!=)/.exec(c) || /\s+AS\s+\[?([^\]]+?)\]?\s*$/i.exec(c) || /\)\s+\[?(\w+)\]?\s*$/.exec(c) || /^\s*[\w.]+\s+\[?(\w+)\]?\s*$/.exec(c) || [])[1];
    const alias = crudas.map(aliasDe).filter(Boolean).map(x => x.toLowerCase().replace(/\s+/g, ''));
    const cols = crudas.map(c => sinVentanas(sinSubconsultas(c.replace(/^\s*(\[[^\]]+\]|[A-Za-z_]\w*)\s*=(?!=)\s*/, '').replace(/\s+AS\s+[\w\[\]]+$/i, '').replace(/\s+\[[^\]]+\]$/, ''))));
    const hayAgregado = cols.some(c => AGREGADO.test(c));
    if (!p.groupBy && !hayAgregado) return null;
    const grupo = p.groupBy ? porComas(p.groupBy).map(norm) : [];
    // agrupar por el alias no se puede, el GROUP BY corre antes que el SELECT
    const conAlias = grupo.find(g => alias.includes(g) && !cols.some(c => norm(c) === g || norm(c).endsWith('.' + g)));
    if (conAlias) return `En SQL Server no puedes agrupar por el alias ${conAlias}, porque el GROUP BY se ejecuta antes que el SELECT y ese nombre todavía no existe. Repite la expresión completa en el GROUP BY. Es el error 207.`;
    for (const c of cols) {
        if (AGREGADO.test(c) || c.trim() === '*' && !p.groupBy) continue;
        if (/^\s*[\d.]+\s*$/.test(c) || /^'.*'$/.test(c.trim()) || c.trim() === '0') continue;
        const n = norm(c);
        const sinAlias = n.replace(/^\w+\./, '');
        if (grupo.includes(n) || grupo.some(g => g.replace(/^\w+\./, '') === sinAlias)) continue;
        return `La columna ${c.trim()} no está en el GROUP BY ni dentro de un COUNT, SUM, AVG, MIN o MAX. SQL Server no sabría cuál valor poner por cada grupo. Es el error 8120.`;
    }
    return null;
}

export function nuevaBase() {
    const db = new SQL.Database();
    funciones(db);
    const r = ejecutar(db, ESQUEMA + DATOS);
    if (r.error) throw new Error('No se pudo armar la tienda ' + r.error.texto);
    db.exec('PRAGMA foreign_keys = ON');
    return db;
}

const tipoDe = l => (/^\s*(\w+)/.exec(l) || [, ''])[1].toUpperCase();

export function tablaObjetivo(lote) {
    const { s } = proteger(lote);
    let m;
    if ((m = /^\s*INSERT\s+(?:INTO\s+)?([#\w\[\]\.]+)/i.exec(s))) return limpiaNombre(m[1]);
    // con JOIN lo que va despues del UPDATE o del DELETE puede ser el alias
    const resolver = (nombre, from) => {
        const piezas = from ? piezasFrom(from.split(/\bWHERE\b/i)[0], true) : null;
        const n = limpiaNombre(nombre).toLowerCase();
        const p = piezas && piezas.find(x => x.alias.toLowerCase() === n || x.tabla.toLowerCase() === n);
        return p ? p.tabla : limpiaNombre(nombre);
    };
    if ((m = /^\s*UPDATE\s+([#\w\[\]\.]+)[\s\S]*?\bFROM\s+([\s\S]+)$/i.exec(s))) return resolver(m[1], m[2]);
    if ((m = /^\s*UPDATE\s+([#\w\[\]\.]+)/i.exec(s))) return limpiaNombre(m[1]);
    if ((m = /^\s*DELETE\s+(?!FROM\b)([#\w\[\]\.]+)\s+FROM\s+([\s\S]+)$/i.exec(s))) return resolver(m[1], m[2]);
    if ((m = /^\s*DELETE\s+(?:FROM\s+)?([#\w\[\]\.]+)/i.exec(s))) return limpiaNombre(m[1]);
    if ((m = /^\s*TRUNCATE\s+TABLE\s+([#\w\[\]\.]+)/i.exec(s))) return limpiaNombre(m[1]);
    return null;
}
const limpiaNombre = n => n.replace(/[\[\]]/g, '').replace(/^dbo\./i, '');

export function lotesDe(sql) {
    const { s, textos } = proteger(sql);
    return dividir(s).map(l => restaurar(l, textos));
}

export function tieneWhere(lote) {
    return /\bWHERE\b/i.test(proteger(lote).s);
}

// corre todo lo que escribio el usuario, lote por lote, y junta resultados y mensajes
export function ejecutar(db, sql) {
    const { s, textos } = proteger(sql);
    const lotes = dividir(s);
    const salida = { resultados: [], mensajes: [], error: null, lotes: [] };
    for (const l of lotes) {
        const original = restaurar(l, textos);
        const tipo = tipoDe(l);
        const ayuda = esSpHelp(original);
        if (ayuda) {
            try {
                const nombre = ayuda[2].replace(/^N?'|'$/g, '').replace(/[\[\]]/g, '').replace(/^dbo\./i, '').trim();
                for (const r of spHelp(db, nombre)) salida.resultados.push({ ...r, sql: original });
                salida.lotes.push({ tipo: 'EXEC', sql: original, afectadas: null, tabla: null });
            } catch (e) {
                salida.error = { texto: e.message, lote: original };
                break;
            }
            continue;
        }
        const deOtroLado = revisarFunciones(l);
        if (deOtroLado) {
            salida.error = { texto: deOtroLado, lote: original };
            break;
        }
        const malAgrupado = revisarAgrupado(original);
        if (malAgrupado) {
            salida.error = { texto: malAgrupado, lote: original };
            break;
        }
        let traducido;
        try {
            traducido = restaurar(traducir(l), textos);
        } catch (e) {
            salida.error = { texto: e.message, lote: original };
            break;
        }
        if (!traducido.trim()) continue;
        try {
            const res = db.exec(traducido);
            if (tipo === 'CREATE') guardarTipos(db, original);
            const nueva = tipo === 'SELECT' ? intoDe(original) : null;
            let afectadas = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'].includes(tipo) ? db.getRowsModified() : null;
            if (nueva) afectadas = db.exec(`SELECT COUNT(*) FROM [${nueva}]`)[0].values[0][0];
            salida.lotes.push({ tipo, sql: original, afectadas, tabla: tablaObjetivo(original) });
            for (const r of res) salida.resultados.push({ columnas: tipo === 'SELECT' ? nombresComoSqlServer(original, r.columns) : r.columns, filas: r.values, sql: original });
            if (nueva) salida.mensajes.push(`Tabla ${nueva} creada. (${afectadas} ${afectadas === 1 ? 'fila afectada' : 'filas afectadas'})`);
            else if (afectadas !== null) salida.mensajes.push(`(${afectadas} ${afectadas === 1 ? 'fila afectada' : 'filas afectadas'})`);
            else if (tipo === 'SELECT' && !res.length) {
                salida.resultados.push({ columnas: nombresComoSqlServer(original, columnasVacias(db, traducido)), filas: [], sql: original });
                salida.mensajes.push('(0 filas)');
            } else if (tipo === 'SELECT') salida.mensajes.push(`(${res[0].values.length} ${res[0].values.length === 1 ? 'fila' : 'filas'})`);
            else if (tipo === 'BEGIN') salida.mensajes.push('Transacción abierta. Lo que hagas no queda hasta que pongas COMMIT.');
            else if (tipo === 'COMMIT') salida.mensajes.push('COMMIT listo, los cambios quedaron guardados.');
            else if (tipo === 'ROLLBACK') salida.mensajes.push('ROLLBACK listo, todo regresó a como estaba antes del BEGIN TRAN.');
            else if (tipo) salida.mensajes.push('Listo.');
        } catch (e) {
            salida.error = { texto: explicarError(e.message), crudo: e.message, lote: original };
            break;
        }
    }
    return salida;
}

// SQL Server no le pone nombre a una columna calculada sin alias
function nombresComoSqlServer(original, columnas) {
    const p = partes(original);
    if (!p || !p.select) return columnas;
    const items = porComasCrudo(proteger(p.select).s).map(c => c.trim());
    if (items.length !== columnas.length || items.some(c => /(^|\.)\*$/.test(c))) return columnas;
    return columnas.map((nombre, i) => {
        const c = items[i];
        const simple = /^(\[[^\]]+\]|\w+)(\.(\[[^\]]+\]|\w+))*$/.test(c) && !/^\d/.test(c) && !/^NULL$/i.test(c);
        const conAlias = /\s+AS\s+(\[[^\]]+\]|\w+|\u0001\d+\u0001)$/i.test(c)
            || (/[)\w\]\u0001]\s+(\[[^\]]+\]|\w+)$/.test(c) && !/\s+END$/i.test(c))
            || /^(\[[^\]]+\]|\w+)\s*=[^=]/.test(c);
        return simple || conAlias ? nombre : '(No column name)';
    });
}

// cuando un select no trae filas igual se quieren ver los encabezados
function columnasVacias(db, sql) {
    try {
        const st = db.prepare(sql);
        const c = st.getColumnNames();
        st.free();
        return c;
    } catch (e) { return []; }
}

export function consultar(db, sql) {
    const r = ejecutar(db, sql);
    if (r.error) throw new Error(r.error.texto);
    return r.resultados[r.resultados.length - 1] || { columnas: [], filas: [] };
}

// foto de una tabla con el rowid para ver que cambio despues
export function foto(db, tabla) {
    try {
        const r = db.exec(`SELECT rowid AS __r, * FROM [${tabla}]`);
        if (!r.length) {
            const st = db.prepare(`SELECT * FROM [${tabla}]`);
            const cols = st.getColumnNames();
            st.free();
            return { columnas: cols, filas: [], ids: [] };
        }
        return { columnas: r[0].columns.slice(1), filas: r[0].values.map(v => v.slice(1)), ids: r[0].values.map(v => v[0]) };
    } catch (e) {
        return null;
    }
}

export function diferencias(antes, despues) {
    const porId = new Map();
    antes.ids.forEach((id, k) => porId.set(id, antes.filas[k]));
    const filas = [];
    const vistos = new Set();
    despues.ids.forEach((id, k) => {
        const fila = despues.filas[k];
        vistos.add(id);
        if (!porId.has(id)) { filas.push({ estado: 'nueva', fila }); return; }
        const vieja = porId.get(id);
        const cambios = fila.map((v, i) => !iguales(v, vieja[i]));
        filas.push({ estado: cambios.some(Boolean) ? 'cambio' : 'igual', fila, vieja, cambios });
    });
    antes.ids.forEach((id, k) => { if (!vistos.has(id)) filas.push({ estado: 'borrada', fila: antes.filas[k] }); });
    return { columnas: despues.columnas, filas };
}

const iguales = (a, b) => normValor(a) === normValor(b);
function normValor(v) {
    if (v === null || v === undefined) return '\u0000';
    if (typeof v === 'number') return (Math.round(v * 100) / 100).toString();
    const n = Number(v);
    if (String(v).trim() !== '' && !isNaN(n) && /^-?\d+(\.\d+)?$/.test(String(v).trim())) return (Math.round(n * 100) / 100).toString();
    return String(v).trim().toLowerCase();
}

// compara dos resultados como lo haria un profe, sin fijarse en los nombres de columna
export function comparar(esperado, obtenido, ordenImporta) {
    if (!obtenido) return { igual: false, motivo: 'La consulta no devolvió ninguna tabla.' };
    if (obtenido.columnas.length !== esperado.columnas.length) {
        return { igual: false, motivo: `Salieron ${obtenido.columnas.length} columnas y se esperaban ${esperado.columnas.length}.`, columnas: { esperadas: esperado.columnas, tuyas: obtenido.columnas } };
    }
    const llave = f => f.map(normValor).join('\u0002');
    const a = esperado.filas.map(llave);
    const b = obtenido.filas.map(llave);
    if (a.length === b.length && a.join('\u0003') === b.join('\u0003')) return { igual: true };
    const as = [...a].sort().join('\u0003'), bs = [...b].sort().join('\u0003');
    if (as === bs) {
        if (ordenImporta) return { igual: false, motivo: 'Los datos están bien pero el orden no. Revisa el ORDER BY.' };
        return { igual: true };
    }
    // si las columnas vienen en otro orden tambien vale
    const t = f => f.map(normValor).sort().join('\u0002');
    const at = esperado.filas.map(t), bt = obtenido.filas.map(t);
    if ([...at].sort().join('\u0003') === [...bt].sort().join('\u0003')) return { igual: true };

    // lo que falta y lo que sobra, contando repetidos
    const cuenta = new Map();
    at.forEach(k => cuenta.set(k, (cuenta.get(k) || 0) + 1));
    const sobran = [];
    obtenido.filas.forEach((f, i) => {
        const n = cuenta.get(bt[i]) || 0;
        if (n > 0) cuenta.set(bt[i], n - 1);
        else sobran.push(f);
    });
    const faltan = [];
    const usadas = new Map();
    bt.forEach(k => usadas.set(k, (usadas.get(k) || 0) + 1));
    esperado.filas.forEach((f, i) => {
        const n = usadas.get(at[i]) || 0;
        if (n > 0) usadas.set(at[i], n - 1);
        else faltan.push(f);
    });
    const motivo = obtenido.filas.length !== esperado.filas.length
        ? `Salieron ${obtenido.filas.length} filas y se esperaban ${esperado.filas.length}.`
        : 'La cantidad de filas cuadra, pero algunos datos no son los que se pedían.';
    return { igual: false, motivo, faltan: { columnas: esperado.columnas, filas: faltan }, sobran: { columnas: obtenido.columnas, filas: sobran } };
}

// datos del primer JOIN para dibujarlo
export function infoJoin(sql) {
    const p = partes(sql);
    if (!p || !p.from) return null;
    const re = /^\s*([\w\[\]\.]+)(?:\s+(?:AS\s+)?(?!(?:INNER|LEFT|RIGHT|FULL|CROSS|JOIN|ON)\b)(\w+))?\s+(INNER\s+|LEFT\s+(?:OUTER\s+)?|RIGHT\s+(?:OUTER\s+)?|FULL\s+(?:OUTER\s+)?)?JOIN\s+([\w\[\]\.]+)(?:\s+(?:AS\s+)?(?!ON\b)(\w+))?\s+ON\s+([\w\.\[\]]+)\s*=\s*([\w\.\[\]]+)/i;
    const m = re.exec(p.from);
    if (!m) return null;
    const tipo = (m[3] || 'INNER').trim().split(/\s+/)[0].toUpperCase();
    const izq = { tabla: limpiaNombre(m[1]), alias: (m[2] || limpiaNombre(m[1])) };
    const der = { tabla: limpiaNombre(m[4]), alias: (m[5] || limpiaNombre(m[4])) };
    const lado = ref => {
        const [a, c] = ref.replace(/[\[\]]/g, '').split('.');
        if (!c) return null;
        if (a.toLowerCase() === izq.alias.toLowerCase()) return { lado: 'izq', col: c };
        if (a.toLowerCase() === der.alias.toLowerCase()) return { lado: 'der', col: c };
        return null;
    };
    const x = lado(m[6]), y = lado(m[7]);
    if (!x || !y || x.lado === y.lado) return null;
    izq.col = x.lado === 'izq' ? x.col : y.col;
    der.col = x.lado === 'der' ? x.col : y.col;
    const extra = p.from.slice(m[0].length).trim();
    return { tipo, izq, der, masJoins: /\bJOIN\b/i.test(extra) };
}
