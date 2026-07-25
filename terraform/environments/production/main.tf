terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

# Network Security Group Module
module "networking" {
  source            = "../../modules/networking"
  environment       = "production"
  allowed_ssh_cidrs = var.allowed_ssh_cidrs
}

# Application Server Compute Module
module "compute" {
  source            = "../../modules/compute"
  environment       = "production"
  instance_type     = var.instance_type
  ssh_key_name      = var.ssh_key_name
  security_group_id = module.networking.security_group_id
}

# Encrypted Backup Storage Module
module "storage" {
  source         = "../../modules/storage"
  environment    = "production"
  bucket_name    = var.backup_bucket_name
  retention_days = 30
}
