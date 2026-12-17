function Page() {
  return <main />;
}

function Settings() {
  return <section />;
}

const routes = [
  { path: '/home', element: <Page /> },
  { path: '/settings', Component: Settings },
];
