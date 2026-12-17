const { format, parse } = require('./module');
const tools = require('./module');

function render(value) {
  return tools.format(parse(value));
}

module.exports = { render };
