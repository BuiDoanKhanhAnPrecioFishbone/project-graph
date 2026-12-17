function format(value) {
  return `value:${value}`;
}

function parse(value) {
  return Number(value);
}

module.exports = { format, parse };
