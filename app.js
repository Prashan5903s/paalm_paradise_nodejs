// All imports
const express = require('express')
const mongoose = require('mongoose')
const flash = require('connect-flash')
const authRoute = require('./route/auth')
const adminRoute = require('./route/admin')
const companyRouter = require('./route/company')
const userRouter = require('./route/user')
const path = require('path')
const bcrypt = require('bcryptjs')
const fs = require('fs')
const cors = require('cors')
const User = require('./model/User')
const AppConfig = require('./model/AppConfig')
const dns = require('dns')

require('dotenv').config()

const app = express()

// Configuration
const MongoURL = process.env.MONGODB_URL
const port = process.env.PORT || 4000

// Base URL path
const BASE_PATH = '/nodeApp'

// Define public directory
const publicDir = path.join(__dirname, 'public')
const imageDir = path.join(publicDir, 'company_logo')
const uploadDir = path.join(publicDir, 'uploads', 'complain')

// DNS configuration
dns.setServers(['1.1.1.1', '8.8.8.8'])

// Ensure required directories exist
if (!fs.existsSync(imageDir)) {
  fs.mkdirSync(imageDir, {
    recursive: true
  })
}

if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, {
    recursive: true
  })
}

// Middleware
app.use(
  cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With'
    ]
  })
)

app.use(
  express.json({
    limit: '50mb'
  })
)

app.use(
  express.urlencoded({
    extended: true,
    limit: '50mb'
  })
)

app.use(flash())

// Serve static files
app.use(
  `${BASE_PATH}/public`,
  express.static(publicDir)
)

// Routes
app.use(`${BASE_PATH}/api/auth`, authRoute)
app.use(`${BASE_PATH}/api/admin`, adminRoute)
app.use(`${BASE_PATH}/api/company`, companyRouter)
app.use(`${BASE_PATH}/api/user`, userRouter)

// Health check route
app.get(`${BASE_PATH}/ping`, (req, res) => {
  res.status(200).send('pong')
})

// Error handler
app.use((error, req, res, next) => {
  console.error('Error:', error)

  res.status(error.statusCode || 500).json({
    status: 'Failure',
    statusCode: error.statusCode || 500,
    message: error.message || 'Internal Server Error'
  })
})

// MongoDB connection and server start
if (!MongoURL) {
  console.error('MONGODB_URL is missing in .env file')
  process.exit(1)
}

mongoose
  .connect(MongoURL)
  .then(() => {
    console.log('MongoDB connected successfully')

    app.listen(port, '127.0.0.1', () => {
      console.log(`Server started on http://127.0.0.1:${port}`)
      console.log(`Base URL: http://127.0.0.1:${port}${BASE_PATH}`)
    })
  })
  .catch(err => {
    console.error('MongoDB connection error:', err)
    process.exit(1)
  })