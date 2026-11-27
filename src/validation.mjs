export class Problem extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function requireValue(test, message) {
  if (!test) throw new Problem(400, "invalid_input", message);
}

export function object(value, label = "数据") {
  requireValue(value !== null && typeof value === "object" && !Array.isArray(value), label + "必须是对象");
  return value;
}

export function shortText(value, label, limit, required = false) {
  requireValue(typeof value === "string", label + "必须是文本");
  const trimmed = value.trim();
  requireValue(trimmed.length <= limit, label + "超过 " + limit + " 字符");
  requireValue(!required || trimmed.length > 0, "请填写" + label);
  return trimmed;
}

export function integer(value, low, high, label) {
  requireValue(Number.isInteger(value) && value >= low && value <= high, label + "超出允许范围");
  return value;
}

export function items(value, limit, label) {
  requireValue(Array.isArray(value) && value.length <= limit, label + "数量超出允许范围");
  return value;
}

export function identifier(value, label = "ID") {
  requireValue(typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value), label + "格式无效");
  return value;
}

export function missing(label) {
  return new Problem(404, "not_found", label + "不存在");
}
