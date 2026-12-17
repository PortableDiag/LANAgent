import express from 'express';
import { authenticateToken } from './auth.js';
import { logger } from '../../utils/logger.js';

const router = express.Router();

/**
 * SSH Connection Management Web Interface
 * Provides secure SSH connection management with credential storage
 */

// API Routes for SSH Management

// Get SSH Connections with optional tag filtering
router.get('/api/connections', authenticateToken, async (req, res) => {
  try {
    const agent = req.app.locals.agent;
    const { tags } = req.query;
    const result = await agent.apiManager.executeAPI('ssh', 'execute', { action: 'list-connections', tags });
    res.json(result);
  } catch (error) {
    console.error('SSH connections API error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to get SSH connections'
    });
  }
});

// Get single SSH Connection by ID. Read from the plugin's list-connections answer, so the
// response carries the same fields as the list (hasPassword/hasPrivateKey, never the secrets).
router.get('/api/connections/:id', authenticateToken, async (req, res) => {
  try {
    const agent = req.app.locals.agent;
    const { id } = req.params;
    const result = await agent.apiManager.executeAPI('ssh', 'execute', { action: 'list-connections' });
    const connection = result?.success && Array.isArray(result.data) ? result.data.find(c => c.id === id) : null;
    if (!connection) {
      return res.status(404).json({ success: false, error: 'Connection not found' });
    }
    res.json({ success: true, data: connection });
  } catch (error) {
    console.error('SSH get connection API error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to get SSH connection'
    });
  }
});

// Create SSH Connection with optional tags
router.post('/api/connections', authenticateToken, async (req, res) => {
  try {
    const agent = req.app.locals.agent;
    const { name, host, port, username, password, privateKey, description, tags } = req.body;

    const result = await agent.apiManager.executeAPI('ssh', 'execute', {
      action: 'save-connection',
      name,
      host,
      port: parseInt(port) || 22,
      username,
      password,
      privateKey,
      description,
      tags
    });
    
    res.json(result);
  } catch (error) {
    console.error('SSH create connection API error:', error);
    logger.error('SSH create connection failed:', { error: error.message, stack: error.stack });
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to create SSH connection'
    });
  }
});

// Update SSH Connection with optional tags
router.put('/api/connections/:id', authenticateToken, async (req, res) => {
  try {
    const agent = req.app.locals.agent;
    const { id } = req.params;
    const { name, host, port, username, password, privateKey, description, tags } = req.body;

    const result = await agent.apiManager.executeAPI('ssh', 'execute', {
      action: 'save-connection',
      id,
      name,
      host,
      port: parseInt(port) || 22,
      username,
      password,
      privateKey,
      description,
      tags
    });
    
    res.json(result);
  } catch (error) {
    console.error('SSH update connection API error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to update SSH connection'
    });
  }
});

// Delete SSH Connection
router.delete('/api/connections/:id', authenticateToken, async (req, res) => {
  try {
    const agent = req.app.locals.agent;
    const { id } = req.params;
    
    const result = await agent.apiManager.executeAPI('ssh', 'execute', { action: 'delete-connection', id });
    res.json(result);
  } catch (error) {
    console.error('SSH delete connection API error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to delete SSH connection'
    });
  }
});

// Test SSH Connection
router.post('/api/connections/:id/test', authenticateToken, async (req, res) => {
  try {
    const agent = req.app.locals.agent;
    const { id } = req.params;
    
    const result = await agent.apiManager.executeAPI('ssh', 'execute', { action: 'test-connection', id });
    res.json(result);
  } catch (error) {
    console.error('SSH test connection API error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to test SSH connection'
    });
  }
});

// Connect via SSH
router.post('/api/connections/:id/connect', authenticateToken, async (req, res) => {
  try {
    const agent = req.app.locals.agent;
    const { id } = req.params;
    
    const result = await agent.apiManager.executeAPI('ssh', 'execute', { action: 'connect', id });
    res.json(result);
  } catch (error) {
    console.error('SSH connect API error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to connect via SSH'
    });
  }
});

// Disconnect from SSH
router.post('/api/connections/:id/disconnect', authenticateToken, async (req, res) => {
  try {
    const agent = req.app.locals.agent;
    const { id } = req.params;
    
    const result = await agent.apiManager.executeAPI('ssh', 'execute', { action: 'disconnect', connectionId: id });
    res.json(result);
  } catch (error) {
    console.error('SSH disconnect API error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to disconnect SSH'
    });
  }
});

// Execute Command via SSH
// Optional 'timeout' (seconds, 1-170): the command is stopped and the call answers
// when it runs longer. Without one the command runs as before, to its own end.
router.post('/api/connections/:id/execute', authenticateToken, async (req, res) => {
  try {
    const agent = req.app.locals.agent;
    const { id } = req.params;
    const { command, timeout } = req.body;

    const asked = Number(timeout);
    const params = { action: 'execute', connectionId: id, command };
    // 170 s: the plugin call itself is cut at 180 s.
    if (Number.isFinite(asked) && asked >= 1) params.timeout = Math.min(Math.floor(asked), 170);

    const result = await agent.apiManager.executeAPI('ssh', 'execute', params);
    
    res.json(result);
  } catch (error) {
    console.error('SSH execute command API error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to execute SSH command'
    });
  }
});

// Get SSH Connection Status
router.get('/api/status', authenticateToken, async (req, res) => {
  try {
    const agent = req.app.locals.agent;
    const result = await agent.apiManager.executeAPI('ssh', 'getStatus');
    res.json(result);
  } catch (error) {
    console.error('SSH status API error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to get SSH status'
    });
  }
});

// Bulk-create SSH connections (one save-connection call per item)
router.post('/api/connections/bulk', authenticateToken, async (req, res) => {
  try {
    const agent = req.app.locals.agent;
    const { connections } = req.body;

    if (!Array.isArray(connections) || connections.length === 0) {
      return res.status(400).json({ success: false, error: 'connections must be a non-empty array' });
    }
    if (connections.length > 50) {
      return res.status(400).json({ success: false, error: 'Too many connections (max 50 per request)' });
    }

    const results = [];
    for (const connection of connections) {
      try {
        // Whitelist fields and force the action LAST so a caller-supplied
        // `action` in the item body cannot override it and invoke an arbitrary
        // plugin action (connect/execute/disconnect).
        const { name, host, port, username, password, privateKey, description, tags } = connection || {};
        const result = await agent.apiManager.executeAPI('ssh', 'execute', {
          name, host, username, password, privateKey, description, tags,
          port: parseInt(port) || 22,
          action: 'save-connection'
        });
        results.push(result);
      } catch (error) {
        results.push({
          success: false,
          error: error.message || 'Failed to create connection',
          connection: connection?.name || connection?.host
        });
      }
    }

    res.json({ success: true, results });
  } catch (error) {
    logger.error('SSH bulk create connections failed:', { error: error.message, stack: error.stack });
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to create SSH connections in bulk'
    });
  }
});

export default router;
