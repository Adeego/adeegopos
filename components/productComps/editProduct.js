'use client'

import React, { useState } from 'react'
import { toast } from '@/components/ui/use-toast'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'

export default function EditProduct({ product, handleEditState, fetchSelectedProduct }) {
  const [formData, setFormData] = useState(product)

  const handleInputChange = (e) => {
    const { name, value } = e.target
    setFormData((prev) => ({ ...prev, [name]: value }))
  }

  const handleSelectChange = (value) => {
    setFormData((prev) => ({ ...prev, status: value }))
  }

  const handleEditing = async () => {
    try {
      const editFields = {
        ...formData,
        buyPrice: parseFloat(formData.buyPrice.toString()),
        stock: parseInt(formData.stock, 10),
        restockThreshold: parseInt(formData.restockThreshold, 10),
        restockPeriod: parseInt(formData.restockPeriod, 10),
      }
      console.log(editFields)
      const result = await window.electronAPI.realmOperation('updateProduct', editFields)
      if (result.success) {
        toast({
          title: "Success",
          description: "Product updated successfully!",
        })
        fetchSelectedProduct()
        handleEditState()
      } else {
        throw new Error(result.error)
      }
    } catch (error) {
      console.error('Error updating product:', error)
      toast({
        title: "Error",
        description: error.message || "Failed to update product. Please try again.",
        variant: "destructive",
      })
    }
  }

  return (
    <Card className="w-full max-w-2xl mx-auto">
      <CardHeader>
        <CardTitle>Edit Product</CardTitle>
      </CardHeader>
      <div >
        <CardContent className="grid gap-4">
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="name">Name</Label>
              <Input id="name" name="name" value={formData.name} onChange={handleInputChange} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="baseUnit">Base Unit</Label>
              <Select onValueChange={(value) => setFormData(prev => ({ ...prev, baseUnit: value }))} defaultValue={formData.baseUnit}>
                <SelectTrigger>
                  <SelectValue placeholder="Select unit" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="PCS">PCS</SelectItem>
                  <SelectItem value="KG">KG</SelectItem>
                  <SelectItem value="G">G</SelectItem>
                  <SelectItem value="L">L</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="flex items-start gap-3 rounded-md border p-3">
            <input
              id="expiryTracked"
              type="checkbox"
              checked={formData.expiryTracked === true}
              onChange={(event) => setFormData((prev) => ({ ...prev, expiryTracked: event.target.checked }))}
              className="mt-1 h-4 w-4"
            />
            <div>
              <Label htmlFor="expiryTracked">Track expiry dates</Label>
              <p className="text-xs text-muted-foreground">
                Future restocks will require a valid future expiry date. Reconcile current stock batches separately.
              </p>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="buyPrice">Buy Price</Label>
              <Input id="buyPrice" name="buyPrice" type="number" value={formData.buyPrice} onChange={handleInputChange} />
              <p className="text-xs text-muted-foreground">
                Variant selling prices are recalculated during restock, not from this edit screen.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="barCode">Bar Code</Label>
              <Input id="barCode" name="barCode" value={formData.barCode} onChange={handleInputChange} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="status">Status</Label>
              <Select onValueChange={handleSelectChange} defaultValue={formData.status}>
                <SelectTrigger>
                  <SelectValue placeholder="Select status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="In Stock">In Stock</SelectItem>
                  <SelectItem value="Out Stock">Out of Stock</SelectItem>
                  <SelectItem value="Archived">Archived</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="category">Category</Label>
              <Select onValueChange={(value) => setFormData(prev => ({ ...prev, category: value }))} defaultValue={formData.category}>
                <SelectTrigger>
                  <SelectValue placeholder="Select category" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="Primary">Primary</SelectItem>
                  <SelectItem value="Secondary">Secondary</SelectItem>
                  <SelectItem value="Perishable">Perishable</SelectItem>
                  <SelectItem value="Drinks">Drinks</SelectItem>
                  <SelectItem value="Reserve">Reserve</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="stockLevel">Stock Level</Label>
              <Input id="stockLevel" name="stock" type="number" value={formData.stock} onChange={handleInputChange} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="restockThreshold">Restock Threshold</Label>
              <Input id="restockThreshold" name="restockThreshold" type="number" value={formData.restockThreshold} onChange={handleInputChange} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="restockPeriod">Restock Period (days)</Label>
              <Input id="restockPeriod" name="restockPeriod" type="number" value={formData.restockPeriod} onChange={handleInputChange} />
            </div>
          </div>
        </CardContent>
        <CardFooter className="flex justify-between">
          <Button variant="outline" onClick={() => {handleEditState()}}>Cancel</Button>
          <Button onClick={() => {handleEditing()}} >Update</Button>
        </CardFooter>
      </div>
    </Card>
  )
}
