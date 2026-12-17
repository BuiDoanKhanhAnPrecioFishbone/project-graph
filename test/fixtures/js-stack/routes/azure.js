import { listItems } from './handler.js';

const app = {
  http(name, options) {
    return { name, options };
  },
};

app.http('items', {
  route: 'items/{id}',
  methods: ['GET'],
  handler: listItems,
});

app.http('health', {
  handler: (request) => ({ status: 200, request }),
});
