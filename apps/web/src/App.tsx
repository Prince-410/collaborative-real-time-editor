import { BrowserRouter, Route, Routes } from 'react-router';
import { DocPage } from './pages/DocPage';
import { Home } from './pages/Home';

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/d/:docId" element={<DocPage />} />
        <Route path="*" element={<Home />} />
      </Routes>
    </BrowserRouter>
  );
}
