window.DiaVerdeRecorridoRapido = (() => {
  const maxParadas = 40;
  const rad = Math.PI / 180;
  const distancia = (a, b) => 111195 * Math.hypot(
    a[0] - b[0], (a[1] - b[1]) * Math.cos(a[0] * rad)
  );
  let ultimoPedido = 0;
  let calculo = null;
  let recorrido = null;
  let posicionGPS = null;
  let fueraDesde = null;
  let reintentarDesde = 0;
  let recalculo = null;
  let avisoDesvio = "";
  let errorInicio = "";
  const capaId = "dv-recorrido-rapido";

  async function pedirRuta(servicio, puntos, parametros, signal) {
    let espera;
    while (!signal.aborted && (espera = ultimoPedido + 1250 - Date.now()) > 0) {
      await new Promise(resolve => setTimeout(resolve, espera));
    }
    if (signal.aborted) throw signal.reason;
    ultimoPedido = Date.now();
    const coordenadas = puntos.map(([lat, lng]) => lng.toFixed(5) + "," + lat.toFixed(5)).join(";");
    const url = "https://routing.openstreetmap.de/routed-car/" + servicio +
      "/v1/driving/" + coordenadas + "?" + parametros;
    const controlador = new AbortController();
    const abortar = () => controlador.abort();
    signal.addEventListener("abort", abortar, {once:true});
    const limite = setTimeout(abortar, 18000);
    try {
      const respuesta = await fetch(url, {signal:controlador.signal, credentials:"omit"});
      if (!respuesta.ok) throw new Error("Servicio de rutas no disponible.");
      const datos = await respuesta.json();
      if (datos.code !== "Ok") throw new Error("No se encontró un trayecto por calles.");
      return datos;
    } finally {
      clearTimeout(limite);
      signal.removeEventListener("abort", abortar);
    }
  }

  function costo(orden, matriz) {
    return orden.slice(1).reduce((total, parada, i) => total + matriz[orden[i]][parada], 0);
  }

  function porCercania(matriz, primera = 0) {
    const restantes = new Set(matriz.map((_, i) => i).slice(1));
    const orden = primera ? [0, primera] : [0];
    restantes.delete(primera);
    while (restantes.size) {
      const fila = matriz[orden.at(-1)];
      const siguiente = [...restantes].reduce((mejor, i) => fila[i] < fila[mejor] ? i : mejor);
      orden.push(siguiente);
      restantes.delete(siguiente);
    }
    return orden;
  }

  function ordenOriginal(tiempos) {
    let orden = porCercania(tiempos);
    let mejorCosto = costo(orden, tiempos);
    for (let vuelta = 0; vuelta < 12; vuelta++) {
      const anterior = mejorCosto;
      for (let a = 1; a < orden.length - 1; a++) {
        for (let b = a + 1; b < orden.length; b++) {
          const alternativa = orden.slice(0, a).concat(orden.slice(a, b + 1).reverse(), orden.slice(b + 1));
          const valor = costo(alternativa, tiempos);
          if (valor < mejorCosto - 0.01) {
            orden = alternativa;
            mejorCosto = valor;
          }
        }
      }
      if (anterior === mejorCosto) break;
    }
    return orden;
  }

  // El orden parte del vehículo y termina en una parada. Los costos son dirigidos.
  function mejorarOrden(orden, matriz) {
    const n = orden.length;
    let mejorCosto = costo(orden, matriz);
    for (let vuelta = 0; vuelta < 22; vuelta++) {
      let mejor = null;
      for (let a = 1; a < n; a++) {
        for (let b = a + 1; b < n; b++) {
          let valor = mejorCosto - matriz[orden[a - 1]][orden[a]] + matriz[orden[a - 1]][orden[b]];
          for (let k = a; k < b; k++) valor += matriz[orden[k + 1]][orden[k]] - matriz[orden[k]][orden[k + 1]];
          if (b + 1 < n) valor += matriz[orden[a]][orden[b + 1]] - matriz[orden[b]][orden[b + 1]];
          if (valor < (mejor?.valor ?? mejorCosto) - 0.001) mejor = {a, b, valor, invertir:true};
        }
      }
      for (let cantidad = 1; cantidad <= 3; cantidad++) {
        for (let a = 1; a + cantidad <= n; a++) {
          const b = a + cantidad - 1;
          const anterior = orden[a - 1], siguiente = orden[b + 1];
          const primero = orden[a], ultimo = orden[b];
          const sinBloque = mejorCosto - matriz[anterior][primero] +
            (siguiente == null ? 0 : matriz[anterior][siguiente] - matriz[ultimo][siguiente]);
          for (let j = 0; j < n; j++) {
            if (j >= a - 1 && j <= b) continue;
            const desde = orden[j], hacia = orden[j + 1];
            const valor = sinBloque + matriz[desde][primero] +
              (hacia == null ? 0 : matriz[ultimo][hacia] - matriz[desde][hacia]);
            if (valor < (mejor?.valor ?? mejorCosto) - 0.001) mejor = {a, b, j, valor};
          }
        }
      }
      if (!mejor) break;
      const {a, b, j, invertir} = mejor;
      const bloque = orden.splice(a, b - a + 1);
      if (invertir) orden.splice(a, 0, ...bloque.reverse());
      else orden.splice(j < a ? j + 1 : j + 1 - bloque.length, 0, ...bloque);
      mejorCosto = costo(orden, matriz);
    }
    return orden;
  }

  function cruces(orden, puntos) {
    const lado = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    let cruces = 0;
    for (let i = 1; i < orden.length; i++) {
      for (let j = i + 2; j < orden.length; j++) {
        const [a, b, c, d] = [orden[i - 1], orden[i], orden[j - 1], orden[j]].map(k => puntos[k]);
        if (lado(a, b, c) * lado(a, b, d) < 0 && lado(c, d, a) * lado(c, d, b) < 0) cruces++;
      }
    }
    return cruces;
  }

  function ordenesCandidatos(puntos, tiempos, distancias, directas) {
    const original = ordenOriginal(tiempos);
    const porCalles = tiempos.map((fila, i) => fila.map((t, j) => t * 4 + distancias[i][j]));
    const primeras = original.slice(1).sort((a, b) => porCalles[0][a] - porCalles[0][b]).slice(0, 8);
    const alternativas = new Map();
    for (const peso of [0, 0.65, 1.8]) {
      const matriz = porCalles.map((fila, i) => fila.map((d, j) => d + directas[i][j] * peso));
      for (const primera of [0, ...primeras]) {
        const semilla = primera ? porCercania(matriz, primera) : original.slice();
        const orden = mejorarOrden(semilla, matriz);
        const clave = orden.join(",");
        if (!alternativas.has(clave)) {
          alternativas.set(clave, {orden, valor:costo(orden, porCalles) +
            0.42 * costo(orden, directas) + 170 * cruces(orden, puntos)});
        }
      }
    }
    alternativas.delete(original.join(","));
    const mejores = [...alternativas.values()].sort((a, b) => a.valor - b.valor);
    const elegidos = [original];
    if (mejores.length) {
      const mejor = mejores[0].orden;
      elegidos.push(mejor);
      const empalmes = new Set(mejor.slice(1).map((p, i) => mejor[i] + "/" + p));
      const distinta = mejores.slice(1).find(({orden}) =>
        orden.slice(1).filter((p, i) => !empalmes.has(orden[i] + "/" + p)).length >= Math.min(4, puntos.length - 1)
      ) || mejores[1];
      if (distinta) elegidos.push(distinta.orden);
    }
    return elegidos.map(orden => orden.slice(1).map(i => i - 1));
  }

  function indicacion(paso) {
    const giro = paso.maneuver;
    const modificador = giro.modifier || "";
    if (giro.type === "arrive") return "Llegada al domicilio";
    if (/roundabout|rotary/.test(giro.type)) return giro.exit ? "Rotonda, salida " + giro.exit : "Tomá la rotonda";
    const calle = paso.name ? " en " + paso.name : "";
    if (modificador === "uturn") return "Hacé un giro en U" + calle;
    const lado = modificador.includes("left") ? "izquierda" : modificador.includes("right") ? "derecha" : "";
    if (!lado) return "Seguí derecho" + calle;
    return (modificador.startsWith("slight") ? "Mantenete a la " : "Girá a la ") + lado + calle;
  }

  async function trazar(inicio, paradas, signal) {
    const datos = await pedirRuta("route", [inicio, ...paradas.map(p => p.p)],
      "overview=false&steps=true&geometries=geojson", signal);
    const tramos = datos.routes?.[0]?.legs;
    if (tramos?.length !== paradas.length || datos.waypoints?.some(p => p.distance > 150)) {
      throw new Error("Alguna dirección queda demasiado lejos de la red de calles.");
    }
    return paradas.map((parada, i) => {
      const tramo = tramos[i];
      const linea = [];
      const giros = [];
      let metros = 0;
      for (const paso of tramo.steps) {
        if (linea.length) giros.push({texto:indicacion(paso), metros});
        const puntos = paso.geometry.coordinates;
        // Un tramo puede superar el límite de argumentos de push(...puntos).
        for (let j = linea.length ? 1 : 0; j < puntos.length; j++) {
          const [lng, lat] = puntos[j];
          linea.push([lat, lng]);
        }
        metros += paso.distance;
      }
      if (!linea.length) throw new Error("El tramo no tiene un trazado válido.");
      return {...parada, linea, giros, metros:tramo.distance, segundos:tramo.duration};
    });
  }

  async function trazarConRecuperacion(inicio, paradas, signal) {
    try {
      return await trazar(inicio, paradas, signal);
    } catch (error) {
      if (!(error?.name === "RangeError") || signal.aborted || paradas.length === 1) throw error;
    }
    // Si es demasiado grande para el dispositivo, repartir el mismo orden
    // en pedidos cortos. Cada bloque empieza donde termina el anterior.
    const cantidad = Math.min(8, Math.floor(paradas.length / 2));
    const tramos = [];
    for (let i = 0; i < paradas.length; i += cantidad) {
      const partida = i === 0 ? inicio : paradas[i - 1].p;
      const parte = await trazar(partida, paradas.slice(i, i + cantidad), signal);
      for (const tramo of parte) tramos.push(tramo);
    }
    return tramos;
  }

  function metricas(tramos) {
    let metros = 0, segundos = 0, repetidos = 0, regresos = 0, recorrido = 0;
    let previo = null, clavePrevia = "";
    const aristas = new Set(), visitas = new Map();
    for (const tramo of tramos) {
      metros += tramo.metros;
      segundos += tramo.segundos;
      for (const punto of tramo.linea) {
        const clave = punto.map(v => v.toFixed(5)).join(",");
        if (clave === clavePrevia) continue;
        if (previo) {
          const d = distancia(previo, punto);
          const arista = [clave, clavePrevia].sort().join("|");
          recorrido += d;
          if (aristas.has(arista)) repetidos += d;
          else if (visitas.has(clave) && recorrido - visitas.get(clave) > 50) regresos++;
          aristas.add(arista);
        }
        visitas.set(clave, recorrido);
        previo = punto;
        clavePrevia = clave;
      }
    }
    return {metros, segundos, repetidos, regresos, puntaje:metros + 4 * segundos + 2 * repetidos + 100 * regresos};
  }

  async function planificar(inicio, paradas, signal) {
    if (paradas.length === 1) return trazar(inicio, paradas, signal);
    const puntos = [inicio, ...paradas.map(p => p.p)];
    let tabla;
    try {
      tabla = await pedirRuta("table", puntos, "annotations=duration,distance", signal);
    } catch (error) {
      if (signal.aborted) throw error;
      try {
        tabla = await pedirRuta("table", puntos, "annotations=duration", signal);
      } catch (segundoError) {
        if (signal.aborted) throw segundoError;
        console.warn("Día Verde: matriz de rutas no disponible.", segundoError);
      }
    }
    const valida = matriz => Array.isArray(matriz) && matriz.length === puntos.length &&
      matriz.every(fila => Array.isArray(fila) && fila.length === puntos.length && fila.every(Number.isFinite));
    const directas = puntos.map(a => puntos.map(b => distancia(a, b)));
    const ordenPorCercania = () => porCercania(directas).slice(1).map(i => paradas[i - 1]);
    if (!valida(tabla?.durations)) return trazarConRecuperacion(inicio, ordenPorCercania(), signal);
    const distancias = valida(tabla.distances) ? tabla.distances : directas;
    let ordenes;
    try {
      ordenes = ordenesCandidatos(puntos, tabla.durations, distancias, directas);
    } catch (error) {
      if (!(error?.name === "RangeError")) throw error;
      console.warn("Día Verde: no se pudo comparar órdenes alternativos.", error);
      return trazarConRecuperacion(inicio, ordenPorCercania(), signal);
    }
    let elegido, mejor, base;
    for (const orden of ordenes) {
      let tramos;
      try {
        tramos = await trazarConRecuperacion(inicio, orden.map(i => paradas[i]), signal);
      } catch (error) {
        if (!elegido || signal.aborted) throw error;
        break;
      }
      let actual;
      try {
        actual = metricas(tramos);
      } catch (error) {
        if (!(error?.name === "RangeError")) throw error;
        return elegido || tramos;
      }
      base ??= actual;
      if (!mejor || (actual.puntaje < mejor.puntaje - 0.1 && actual.segundos <= base.segundos * 1.05 &&
          actual.metros <= base.metros * 1.03 && actual.repetidos <= base.repetidos + 1 && actual.regresos <= base.regresos)) {
        elegido = tramos;
        mejor = actual;
      }
    }
    return elegido;
  }

  function proyeccion(punto, tramo) {
    let desvio = Infinity, avanzado = 0, longitud = 0;
    for (let i = 1; i < tramo.linea.length; i++) {
      const a = tramo.linea[i - 1], b = tramo.linea[i];
      const cos = Math.cos(a[0] * rad);
      const dx = (b[1] - a[1]) * cos, dy = b[0] - a[0];
      const f = Math.min(1, Math.max(0, ((punto[1] - a[1]) * cos * dx + (punto[0] - a[0]) * dy) / (dx * dx + dy * dy || 1)));
      const largo = distancia(a, b);
      const error = distancia(punto, [a[0] + f * dy, a[1] + f * (b[1] - a[1])]);
      if (error < desvio) {
        desvio = error;
        avanzado = longitud + f * largo;
      }
      longitud += largo;
    }
    return longitud ? {desvio, avance:avanzado / longitud * tramo.metros} :
      {desvio:distancia(punto, tramo.p), avance:0};
  }

  function posicionValida(pos) {
    const c = pos?.coords;
    return !!c && Number.isFinite(c.accuracy) && c.accuracy >= 0 && c.accuracy <= 100 &&
      !!DVContract.coords({lat:c.latitude, lng:c.longitude});
  }

  async function gpsInicial(signal) {
    const android = window.AndroidGPS;
    if (android?.ownsGpsUploads && typeof android.getCurrentPosition === "function") {
      try {
        const pos = await android.getCurrentPosition();
        if (signal.aborted) throw signal.reason;
        if (posicionValida(pos)) return {...pos, timestamp:pos.timestamp || Date.now()};
      } catch (error) {
        if (signal.aborted) throw error;
        console.warn("Día Verde: no se obtuvo la ubicación desde Android.", error);
      }
    }
    const gps = navigator.geolocation;
    if (!gps) throw new Error("Esta vista no permite usar la ubicación.");
    return new Promise((resolve, reject) => {
      let watch, mejor = Infinity, terminado = false;
      const cancelar = () => terminar(signal.reason);
      const opciones = {enableHighAccuracy:true, maximumAge:0, timeout:20000};
      const permiso = "Permití la ubicación precisa para iniciar el recorrido rápido.";
      const limite = setTimeout(() => terminar(new Error(Number.isFinite(mejor) ?
        "El GPS no alcanzó la precisión requerida. Probá al aire libre." :
        "El GPS no entregó una ubicación. Verificá que esté activado.")), 30000);
      function terminar(error, punto) {
        if (terminado) return;
        terminado = true;
        clearTimeout(limite);
        signal.removeEventListener("abort", cancelar);
        try { if (watch != null) gps.clearWatch(watch); }
        catch (error) { console.warn("Día Verde: no se pudo cerrar la búsqueda GPS.", error); }
        if (error) reject(error);
        else resolve(punto);
      }
      if (signal.aborted) {
        terminar(signal.reason);
        return;
      }
      signal.addEventListener("abort", cancelar, {once:true});
      try {
        watch = gps.watchPosition(pos => {
          const precision = pos?.coords?.accuracy;
          if (Number.isFinite(precision) && precision >= 0) mejor = Math.min(mejor, precision);
          if (posicionValida(pos)) terminar(null, pos);
        }, error => {
          if (error.code === 1) terminar(new Error(permiso));
        }, opciones);
      } catch (error) {
        console.warn("Día Verde: no se pudo observar el GPS del navegador.", error);
        try {
          gps.getCurrentPosition(pos => {
            if (posicionValida(pos)) terminar(null, pos);
            else terminar(new Error("El GPS no alcanzó la precisión requerida. Probá al aire libre."));
          }, errorGPS => {
            terminar(new Error(errorGPS.code === 1 ? permiso : "El GPS no entregó una ubicación. Verificá que esté activado."));
          }, opciones);
        } catch (errorGPS) {
          terminar(new Error("No se pudo consultar el GPS en esta vista."));
        }
      }
    });
  }

  const claveParada = d => DVContract.normalize(d.clave || DVContract.claimKey(d));
  const claveAlmacenamiento = () => getRouteStorageKey() + "_rapido";

  function guardar() {
    try {
      if (recorrido) localStorage.setItem(claveAlmacenamiento(), JSON.stringify(recorrido));
      else localStorage.removeItem(claveAlmacenamiento());
    } catch (error) {
      console.warn("No se pudo guardar el plan del recorrido rápido:", error);
    }
  }

  function dibujar() {
    dvWhenMapReady(() => {
      const m = map._map;
      if (!recorrido?.tramos.length) {
        for (const sufijo of ["-actual", "-pendiente"]) {
          if (m.getLayer(capaId + sufijo)) m.removeLayer(capaId + sufijo);
        }
        if (m.getSource(capaId)) m.removeSource(capaId);
        return;
      }
      const datos = {type:"FeatureCollection", features:recorrido.tramos
        .map((tramo, i) => ({type:"Feature", properties:{actual:i === 0}, geometry:{type:"LineString",
          coordinates:tramo.linea.map(([lat, lng]) => [lng, lat])}}))
        .filter(tramo => tramo.geometry.coordinates.length > 1)};
      const fuente = m.getSource(capaId);
      if (fuente) {
        fuente.setData(datos);
        return;
      }
      m.addSource(capaId, {type:"geojson", data:datos});
      for (const actual of [false, true]) {
        m.addLayer({id:capaId + (actual ? "-actual" : "-pendiente"), type:"line", source:capaId,
          filter:["==", ["get", "actual"], actual], layout:{"line-cap":"round", "line-join":"round"},
          paint:{"line-color":actual ? "#1263b3" : "#2a77b8", "line-width":actual ? 7 : 4, "line-opacity":actual ? 0.95 : 0.64}});
      }
    });
  }

  function mostrarEstado() {
    let html;
    if (calculo) {
      html = "<strong>" + esc(calculo.mensaje) + "</strong>";
    } else if (recorrido?.tramos.length && recorridoActivo) {
      const tramo = recorrido.tramos[0];
      let indicacion = "Esperando una posición GPS actualizada.";
      if (posicionGPS) {
        const {avance, desvio} = proyeccion(posicionGPS.punto, tramo);
        const cerca = distancia(posicionGPS.punto, tramo.p) < 30 || (tramo.metros - avance < 20 && desvio < 25);
        const giro = tramo.giros.find(g => g.metros >= avance - 5);
        const metros = Math.max(0, (giro?.metros ?? tramo.metros) - avance);
        const distanciaTexto = metros >= 1000 ? (metros / 1000).toFixed(1).replace(".", ",") + " km" : Math.round(metros) + " m";
        indicacion = cerca ? "Llegaste. Registrá la foto para continuar." :
          (giro?.texto || "Seguí hasta el domicilio") + " · " + distanciaTexto;
      }
      const n = recorrido.total - recorrido.tramos.length + 1;
      html = "<strong>Recorrido rápido · Parada " + n + " de " + recorrido.total + "</strong><br>" +
        "Próxima: " + esc(tramo.nombre) + "<br>" + esc(avisoDesvio || indicacion) +
        '<br><small>Ruta: OSRM / FOSSGIS · <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a> · ' +
        '<a href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noopener">Corregir mapa</a></small>';
    } else if (errorInicio && !recorridoActivo) {
      html = esc(errorInicio);
    } else {
      return false;
    }
    if (routeStatus.innerHTML !== html) routeStatus.innerHTML = html;
    routeStatus.classList.toggle("active", recorridoActivo);
    return true;
  }

  function cancelarCalculo() {
    const habiaMensaje = Boolean(calculo || errorInicio);
    calculo?.controller.abort();
    calculo = null;
    errorInicio = "";
    return habiaMensaje;
  }

  function reiniciarDesvio() {
    recalculo?.abort();
    recalculo = null;
    fueraDesde = null;
    reintentarDesde = 0;
    avisoDesvio = "";
  }

  function detener() {
    cancelarCalculo();
    reiniciarDesvio();
    if (!recorrido) return;
    recorrido = null;
    posicionGPS = null;
    guardar();
    dibujar();
    refrescarEstadosMarcadoresReclamos();
  }

  function candidatos(excluir) {
    return [...new Map(data.filter(d => coincideZona(d, selectedZone) && !estaRealizadaHoy(d) && !excluir.has(claveParada(d)))
      .map(d => [claveParada(d), {clave:claveParada(d), nombre:(d.calle + " " + (d.numero || "")).trim(),
        p:obtenerLatLngReclamo(d)}])).values()];
  }

  async function iniciar() {
    if (calculo || recorridoActivo || !selectedZone || !dvPanelGpsUsuario().usuario) return;
    const tarea = {controller:new AbortController(), mensaje:"Revisando las paradas pendientes…", etapa:"las paradas"};
    const {signal} = tarea.controller;
    calculo = tarea;
    errorInicio = "";
    actualizarBotonesRecorrido();
    mostrarEstado();
    try {
      try {
        await cargarDatos();
      } catch (error) {
        console.warn("Día Verde: se conservan las direcciones cargadas.", error);
      }
      if (signal.aborted) return;
      // La evidencia local cuenta desde que IndexedDB confirmó la foto.
      const cola = await dvListarEvidenciasPendientes();
      if (signal.aborted) return;
      const hoy = DVContract.dayKey();
      const excluir = new Set(cola.filter(e => e.datos?.claveReclamo && e.datos.timestamp && DVContract.dayKey(e.datos.timestamp) === hoy)
        .map(e => DVContract.normalize(e.datos.claveReclamo)));
      const paradas = candidatos(excluir);
      if (!paradas.length) throw new Error("No hay direcciones pendientes en esta zona.");
      if (paradas.length > maxParadas) throw new Error("El recorrido rápido admite hasta 40 direcciones pendientes.");
      if (paradas.some(p => !p.p)) throw new Error("Hay direcciones pendientes sin ubicación confirmada. Revisá la zona antes de calcular.");
      tarea.etapa = "la ubicación GPS";
      tarea.mensaje = "Buscando una ubicación GPS precisa…";
      mostrarEstado();
      const pos = await gpsInicial(signal);
      if (signal.aborted) return;
      tarea.etapa = "el trazado por calles";
      tarea.mensaje = "Comparando recorridos por calles…";
      mostrarEstado();
      const punto = [pos.coords.latitude, pos.coords.longitude];
      const tramos = await planificar(punto, paradas, signal);
      if (signal.aborted || calculo !== tarea) return;
      calculo = null;
      tarea.etapa = "el inicio del seguimiento";
      iniciarRecorrido();
      if (!recorridoActivo) return;
      recorrido = {id:recorridoId, dia:hoy, total:tramos.length, tramos};
      posicionGPS = {punto, precision:pos.coords.accuracy};
      guardar();
      dibujar();
      refrescarEstadosMarcadoresReclamos();
      if (!window.AndroidGPS && pos.coords.accuracy <= 50) registrarPuntoRecorrido(pos);
      reconciliar(data.filter(d => coincideZona(d, recorridoZona) && estaRealizadaHoy(d)));
      mostrarEstado();
    } catch (error) {
      if (!signal.aborted) {
        if (error?.name === "RangeError") {
          console.warn("Día Verde: falló " + tarea.etapa + " del recorrido rápido.", error);
          errorInicio = "No se pudo completar " + tarea.etapa + " del recorrido rápido. Volvé a intentar.";
        } else {
          errorInicio = error?.name === "TypeError" ?
            "No se pudo conectar al servicio de rutas. Volvé a intentar." :
            error.message || "No se pudo calcular el recorrido. Revisá la conexión y volvé a intentar.";
        }
      }
    } finally {
      if (calculo === tarea) calculo = null;
      actualizarBotonesRecorrido();
      mostrarEstado();
    }
  }

  function recuperar() {
    if (!recorridoActivo || recorrido?.id === recorridoId) return;
    try {
      const guardado = JSON.parse(localStorage.getItem(claveAlmacenamiento()) || "null");
      if (guardado?.id !== recorridoId || guardado.dia !== DVContract.dayKey() || !guardado.tramos?.length) return;
      recorrido = guardado;
      const ultimo = recorridoPuntos.at(-1);
      posicionGPS = ultimo ? {punto:[ultimo.lat, ultimo.lng], precision:ultimo.precision} : null;
      dibujar();
      refrescarEstadosMarcadoresReclamos();
      mostrarEstado();
      dvListarEvidenciasPendientes().then(cola => {
        if (recorrido !== guardado) return;
        const evidencias = cola.filter(item => item.datos?.claveReclamo && item.datos.timestamp && DVContract.dayKey(item.datos.timestamp) === guardado.dia);
        avanzar(new Set(evidencias.map(item => DVContract.normalize(item.datos.claveReclamo))));
      }).catch(error => console.warn("No se pudo recuperar la cola de evidencias:", error));
    } catch (error) {
      console.warn("No se pudo recuperar el recorrido rápido:", error);
    }
  }

  function avanzar(claves) {
    if (!recorrido) return;
    const anterior = recorrido.tramos[0];
    const pendientes = recorrido.tramos.filter(t => !claves.has(t.clave));
    if (pendientes.length === recorrido.tramos.length) return;
    if (!pendientes.length) {
      finalizarRecorrido();
      mostrarToast("Recorrido rápido finalizado.");
      return;
    }
    recorrido.tramos = pendientes;
    if (anterior !== pendientes[0]) reiniciarDesvio();
    guardar();
    dibujar();
    refrescarEstadosMarcadoresReclamos();
    mostrarEstado();
  }

  function reconciliar(items) {
    if (recorrido) avanzar(new Set(items.map(claveParada)));
  }

  function evidencia(datos) {
    if (recorrido?.id === datos.idRecorrido) avanzar(new Set([DVContract.normalize(datos.claveReclamo)]));
  }

  function fueraDeRuta(tramo) {
    if (!posicionGPS || !Number.isFinite(posicionGPS.precision) || posicionGPS.precision > 35) return false;
    const {punto, precision} = posicionGPS;
    return distancia(punto, tramo.p) >= 30 && proyeccion(punto, tramo).desvio > Math.max(40, 1.5 * precision);
  }

  function posicion(punto) {
    if (!recorrido || !recorridoActivo) return;
    posicionGPS = {punto:[punto.lat, punto.lng], precision:punto.precision};
    const tramo = recorrido.tramos[0];
    if (!fueraDeRuta(tramo)) {
      if (fueraDesde !== null || recalculo) reiniciarDesvio();
      mostrarEstado();
      return;
    }
    const ahora = Date.now();
    fueraDesde ??= ahora;
    if (!recalculo && ahora - fueraDesde >= 3000 && ahora >= reintentarDesde) {
      recalcular(tramo, posicionGPS.punto);
    } else {
      if (!avisoDesvio) avisoDesvio = "Confirmando desvío…";
      mostrarEstado();
    }
  }

  async function recalcular(tramo, inicio) {
    const controller = new AbortController();
    recalculo = controller;
    reintentarDesde = Date.now() + 15000;
    avisoDesvio = "Recalculando hacia la próxima parada…";
    mostrarEstado();
    try {
      const [nuevo] = await trazar(inicio, [tramo], controller.signal);
      if (controller.signal.aborted || recorrido?.tramos[0] !== tramo || !fueraDeRuta(tramo)) return;
      if (proyeccion(posicionGPS.punto, nuevo).desvio > Math.max(40, 1.5 * posicionGPS.precision)) {
        throw new Error("El vehículo se movió fuera del nuevo tramo.");
      }
      recorrido.tramos[0] = nuevo;
      avisoDesvio = "";
      fueraDesde = null;
      guardar();
      dibujar();
    } catch (error) {
      if (!controller.signal.aborted) avisoDesvio = "No se pudo recalcular. Se conserva el recorrido y se reintentará.";
    } finally {
      if (recalculo === controller) recalculo = null;
      mostrarEstado();
    }
  }

  return {iniciar, cancelarCalculo, detener, recuperar, reconciliar, evidencia, posicion, mostrarEstado,
    calculando:() => !!calculo,
    proxima:item => !!recorrido && recorrido.tramos[0]?.clave === claveParada(item)};
})();

window.dvRapido = window.DiaVerdeRecorridoRapido;
