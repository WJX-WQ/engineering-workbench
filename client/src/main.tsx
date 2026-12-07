import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import { App, AppErrorBoundary } from './App';
import { DataProvider } from './hooks/data';
import { initializeNativeBridge } from './native';
import './styles.css';

initializeNativeBridge();

const router = createBrowserRouter([{ path: '*', element: <DataProvider><App/></DataProvider> }]);
createRoot(document.getElementById('root')!).render(<StrictMode><AppErrorBoundary><RouterProvider router={router}/></AppErrorBoundary></StrictMode>);
