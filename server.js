import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import pkg from 'pg';
const { Pool } = pkg;
import dotenv from 'dotenv';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
app.use(cors());
app.use(express.json());

// Base de données (Supabase)
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// Middleware d'authentification
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Token requis' });
  }

  jwt.verify(token, process.env.JWT_SECRET || 'lavagemax-secret', (err, user) => {
    if (err) return res.status(403).json({ error: 'Token invalide' });
    req.user = user;
    next();
  });
};

// ROUTES API

// 1. CONNEXION
app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    // Rechercher l'utilisateur
    const result = await pool.query(
      'SELECT * FROM users WHERE email = $1',
      [email]
    );

    if (result.rows.length === 0) {
      return res.status(400).json({ error: 'Utilisateur non trouvé' });
    }

    const user = result.rows[0];

    // Vérifier le mot de passe
    const validPassword = await bcrypt.compare(password, user.password_hash);
    if (!validPassword) {
      return res.status(400).json({ error: 'Mot de passe incorrect' });
    }

    // Générer le token JWT
    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role },
      process.env.JWT_SECRET || 'lavagemax-secret',
      { expiresIn: '24h' }
    );

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role
      }
    });

  } catch (error) {
    console.error('Erreur login:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// 2. DASHBOARD - Statistiques
app.get('/api/dashboard', authenticateToken, async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];

    // Recettes du jour
    const recettesResult = await pool.query(
      `SELECT COALESCE(SUM(amount), 0) as total 
       FROM transactions 
       WHERE type = 'income' AND DATE(date) = $1`,
      [today]
    );

    // Dépenses du jour
    const depensesResult = await pool.query(
      `SELECT COALESCE(SUM(amount), 0) as total 
       FROM transactions 
       WHERE type = 'expense' AND DATE(date) = $1`,
      [today]
    );

    // Bénéfice du jour
    const recettes = parseFloat(recettesResult.rows[0].total);
    const depenses = parseFloat(depensesResult.rows[0].total);
    const benefice = recettes - depenses;

    // Dernières transactions
    const transactionsResult = await pool.query(
      `SELECT t.*, v.plate_number, c.name as client_name 
       FROM transactions t
       LEFT JOIN vehicles v ON t.vehicle_id = v.id
       LEFT JOIN clients c ON v.client_id = c.id
       ORDER BY t.date DESC LIMIT 10`
    );

    res.json({
      recettes,
      depenses,
      benefice,
      recentTransactions: transactionsResult.rows
    });

  } catch (error) {
    console.error('Erreur dashboard:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// 3. TRANSACTIONS - Ajouter
app.post('/api/transactions', authenticateToken, async (req, res) => {
  try {
    const { type, description, amount, vehicle_id, client_name, plate_number, wash_type } = req.body;

    let vehicleId = vehicle_id;

    // Si nouveau véhicule/client
    if (!vehicleId && client_name && plate_number) {
      // Créer ou trouver le client
      let clientResult = await pool.query(
        'SELECT id FROM clients WHERE name = $1',
        [client_name]
      );

      let clientId;
      if (clientResult.rows.length === 0) {
        clientResult = await pool.query(
          'INSERT INTO clients (name) VALUES ($1) RETURNING id',
          [client_name]
        );
      }
      clientId = clientResult.rows[0].id;

      // Créer ou trouver le véhicule
      let vehicleResult = await pool.query(
        'SELECT id FROM vehicles WHERE plate_number = $1 AND client_id = $2',
        [plate_number, clientId]
      );

      if (vehicleResult.rows.length === 0) {
        vehicleResult = await pool.query(
          'INSERT INTO vehicles (plate_number, client_id) VALUES ($1, $2) RETURNING id',
          [plate_number, clientId]
        );
      }
      vehicleId = vehicleResult.rows[0].id;
    }

    // Insérer la transaction
    const result = await pool.query(
      `INSERT INTO transactions (type, description, amount, vehicle_id, wash_type) 
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [type, description, amount, vehicleId, wash_type]
    );

    res.status(201).json(result.rows[0]);

  } catch (error) {
    console.error('Erreur transaction:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// 4. TRANSACTIONS - Lister
app.get('/api/transactions', authenticateToken, async (req, res) => {
  try {
    const { startDate, endDate, type } = req.query;
    
    let query = `
      SELECT t.*, v.plate_number, c.name as client_name 
      FROM transactions t
      LEFT JOIN vehicles v ON t.vehicle_id = v.id
      LEFT JOIN clients c ON v.client_id = c.id
      WHERE 1=1
    `;
    const params = [];
    let paramCount = 0;

    if (startDate) {
      paramCount++;
      query += ` AND DATE(t.date) >= $${paramCount}`;
      params.push(startDate);
    }

    if (endDate) {
      paramCount++;
      query += ` AND DATE(t.date) <= $${paramCount}`;
      params.push(endDate);
    }

    if (type) {
      paramCount++;
      query += ` AND t.type = $${paramCount}`;
      params.push(type);
    }

    query += ' ORDER BY t.date DESC';

    const result = await pool.query(query, params);
    res.json(result.rows);

  } catch (error) {
    console.error('Erreur transactions:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// 5. UTILISATEURS - Ajouter (Admin seulement)
app.post('/api/users', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Accès non autorisé' });
    }

    const { name, email, password, role } = req.body;

    // Vérifier si l'email existe déjà
    const existingUser = await pool.query(
      'SELECT id FROM users WHERE email = $1',
      [email]
    );

    if (existingUser.rows.length > 0) {
      return res.status(400).json({ error: 'Email déjà utilisé' });
    }

    // Hasher le mot de passe
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(password, saltRounds);

    // Créer l'utilisateur
    const result = await pool.query(
      'INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id, name, email, role',
      [name, email, passwordHash, role]
    );

    res.status(201).json(result.rows[0]);

  } catch (error) {
    console.error('Erreur création utilisateur:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Démarrer le serveur
app.listen(PORT, () => {
  console.log(`🚀 Serveur backend LavageMax sur le port ${PORT}`);
});