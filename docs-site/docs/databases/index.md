---
sidebar_position: 0
title: "Database Documentation"
description: "Supported databases for Bike4Mind: MongoDB Atlas for hosted deployments and MongoDB Community for self-host."
content_type: ["conceptual"]
feature_status: stable
audience: ["administrators", "developers"]
spiciness: mild
visibility: public
maturity: approved
related_features: ["databases", "infrastructure"]
tags: ["databases", "aws", "database", "deployment", "ai"]
last_reviewed: 2026-12-01
---

# Database Documentation

Bike4Mind runs on MongoDB 7 or later: MongoDB Atlas for hosted deployments, or MongoDB Community for self-host. AWS DocumentDB is no longer supported.

## Supported Databases

### MongoDB Atlas (Default)
- **Use Case**: Cloud-native deployments, SaaS environments
- **Features**: Fully managed, automatic backups, global clusters, Atlas Vector Search
- **Best For**: Most standard deployments
- **Setup**: [Prerequisites](../deployment/prerequisites.md)

### MongoDB Community
- **Use Case**: Self-host deployments
- **Requirement**: Must run as a replica set, since transactions need one
- **Setup**: [Self-Host Quickstart](../self-host/index.md)

## Environment Variables

All database connections use the `MONGODB_URI` environment variable:

```bash
# MongoDB Atlas
MONGODB_URI="mongodb+srv://username:password@cluster.mongodb.net/dbname"

# MongoDB Community (self-host replica set)
MONGODB_URI="mongodb://mongo:27017/bike4mind?replicaSet=rs0"
```
