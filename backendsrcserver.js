const express = require('express');
const cors = require('cors');
const { Sequelize } = require('sequelize');
const http = require('http');
const { Server } = require('socket.io');
require('dotenv').config();

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: process.env.FRONTEND_URL || "http://localhost:3000",
    methods: ["GET", "POST"]
  }
});

// Middleware
app.use(cors());
app.use(express.json());

// Database connection
const sequelize = new Sequelize(process.env.DATABASE_URL, {
  dialect: 'postgres',
  logging: false,
  dialectOptions: {
    ssl: process.env.NODE_ENV === 'production' ? {
      require: true,
      rejectUnauthorized: false
    } : false
  }
});

// Test DB connection
sequelize.authenticate()
  .then(() => console.log('Database connected'))
  .catch(err => console.error('Database connection error:', err));

// Models (Simplified from full schema)
const User = require('./models/User')(sequelize);
const Door = require('./models/Door')(sequelize);
const AccessLog = require('./models/AccessLog')(sequelize);
const TemporaryAccess = require('./models/TemporaryAccess')(sequelize);

// Sync database
sequelize.sync({ alter: true });

// WebSocket for real-time updates
io.on('connection', (socket) => {
  console.log('New client connected:', socket.id);
  
  socket.on('subscribe', (doorId) => {
    socket.join(`door-${doorId}`);
  });
  
  socket.on('disconnect', () => {
    console.log('Client disconnected:', socket.id);
  });
});

// Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/users', require('./routes/users'));
app.use('/api/doors', require('./routes/doors'));
app.use('/api/access', require('./routes/access'));
app.use('/api/device', require('./routes/device'));

// ESP32 Device API (CRITICAL)
app.post('/api/device/access-request', async (req, res) => {
  try {
    const { device_id, rfid_uid, timestamp } = req.body;
    
    // Validate device
    const door = await Door.findOne({ where: { device_id } });
    if (!door) {
      return res.status(404).json({ error: 'Device not registered' });
    }
    
    // Check for temporary access first
    const tempAccess = await TemporaryAccess.findOne({
      where: {
        code: rfid_uid,
        is_active: true,
        valid_from: { [Sequelize.Op.lte]: new Date() },
        valid_until: { [Sequelize.Op.gte]: new Date() },
        use_count: { [Sequelize.Op.lt]: Sequelize.col('max_uses') }
      }
    });
    
    let user = null;
    let accessGranted = false;
    let reason = '';
    
    if (tempAccess) {
      // Temporary access granted
      accessGranted = true;
      tempAccess.use_count += 1;
      if (tempAccess.use_count >= tempAccess.max_uses) {
        tempAccess.is_active = false;
      }
      await tempAccess.save();
      user = await User.findByPk(tempAccess.user_id);
      reason = 'temporary_access';
    } else {
      // Check regular user
      user = await User.findOne({ where: { rfid_uid } });
      
      if (user && user.status === 'active') {
        // Check schedule (simplified - implement full logic)
        const now = new Date();
        const hour = now.getHours();
        accessGranted = hour >= 8 && hour <= 18; // 8AM-6PM
        reason = accessGranted ? 'granted' : 'outside_schedule';
      } else {
        reason = user ? 'inactive_user' : 'user_not_found';
      }
    }
    
    // Log the attempt
    const log = await AccessLog.create({
      user_id: user?.id,
      door_id: door.id,
      rfid_uid,
      access_granted: accessGranted,
      denial_reason: accessGranted ? null : reason,
      attempted_at: new Date()
    });
    
    // Broadcast real-time update
    io.to(`door-${door.id}`).emit('access_attempt', {
      log_id: log.id,
      user: user ? { name: `${user.first_name} ${user.last_name}` } : null,
      door: door.name,
      granted: accessGranted,
      timestamp: new Date()
    });
    
    // Send alert if denied
    if (!accessGranted && ['user_not_found', 'inactive_user'].includes(reason)) {
      // Find admin users to notify
      const admins = await User.findAll({ where: { role: 'admin' } });
      admins.forEach(admin => {
        io.to(`user-${admin.id}`).emit('security_alert', {
          type: 'access_denied',
          message: `Unauthorized access attempt at ${door.name}`,
          rfid_uid,
          timestamp: new Date()
        });
      });
    }
    
    // Response to ESP32
    res.json({
      access_granted: accessGranted,
      user: user ? {
        id: user.id,
        name: `${user.first_name} ${user.last_name}`,
        role: user.role
      } : null,
      door_action: accessGranted ? 'unlock' : 'deny',
      unlock_duration: accessGranted ? 5000 : 0,
      message: accessGranted ? `Access granted. Welcome ${user.first_name}!` : `Access denied: ${reason}`,
      log_id: log.id
    });
    
  } catch (error) {
    console.error('Access request error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date() });
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});