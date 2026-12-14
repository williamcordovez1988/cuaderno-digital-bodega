export function applyCorsHeaders(res: any, extraHeaders = ''): void {
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    `Content-Type, Authorization${extraHeaders ? `, ${extraHeaders}` : ''}`
  );
  res.setHeader('Content-Type', 'application/json');
}

export function parseRequestBody(req: any): Record<string, any> {
  if (!req || req.body == null) return {};
  if (typeof req.body === 'string') {
    try {
      return req.body.trim() ? JSON.parse(req.body) : {};
    } catch {
      throw new Error('El cuerpo de la solicitud no es JSON válido.');
    }
  }
  if (Buffer.isBuffer(req.body)) {
    const str = req.body.toString('utf8').trim();
    if (!str) return {};
    try {
      return JSON.parse(str);
    } catch {
      throw new Error('El cuerpo de la solicitud no es JSON válido.');
    }
  }
  if (typeof req.body === 'object') {
    return req.body;
  }
  return {};
}

export function sendJsonResponse(res: any, status: number, body: unknown): void {
  if (typeof res.status === 'function' && typeof res.json === 'function') {
    res.status(status).json(body);
    return;
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}
