variable "environment" {
  type        = string
  description = "Deployment environment name"
  default     = "production"
}

variable "instance_type" {
  type        = string
  description = "Hardware tier for app server"
  default     = "t3.medium"
}

variable "security_group_id" {
  type        = string
  description = "ID of the security group to attach"
}

variable "ssh_key_name" {
  type        = string
  description = "SSH public key name registered in cloud provider"
  default     = "nextgen-prod-key"
}

variable "ami_id" {
  type        = string
  description = "Machine Image ID (Ubuntu 22.04 LTS recommended)"
  default     = "ami-0c7217cdde317cfec"
}
