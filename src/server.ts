import app from './app';
import { testConnection } from './config/db';
import { validateSecurityConfig } from './config/security';
import { OrderNotificationWorker } from './services/orderNotificationWorker';

const PORT = process.env.PORT || 5000;

const startServer = async () => {
  try {
    // Enforce required production secrets before accepting traffic
    validateSecurityConfig();

    // Verify database connection at startup
    const dbStatus = await testConnection();
    if (dbStatus.success) {
      console.log(`[Database]: Connected to MySQL database "${dbStatus.database}" successfully.`);
    } else {
      console.error(`[Database Error]: Failed to connect to MySQL database: ${dbStatus.message}`);
      throw new Error(`Database connection failed: ${dbStatus.message}`);
    }

    const server = app.listen(PORT, () => {
      console.log(`[Server]: Server is running at http://localhost:${PORT}`);
      console.log(`[Server]: API endpoints documentation at http://localhost:${PORT}/`);
      console.log(`[Server]: Health check available at http://localhost:${PORT}/api/health`);
      OrderNotificationWorker.start();
    });

    const shutdown = async (signal: string) => {
      console.log(`[Server]: Received ${signal}, shutting down gracefully...`);
      await OrderNotificationWorker.stop();
      server.close(() => {
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 5000).unref();
    };

    process.once('SIGTERM', () => {
      void shutdown('SIGTERM');
    });
    process.once('SIGINT', () => {
      void shutdown('SIGINT');
    });
  } catch (error) {
    console.error('[Server Error]: Failed to start server:', error);
    process.exit(1);
  }
};

startServer();
